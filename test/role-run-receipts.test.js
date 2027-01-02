import test from "node:test";
import assert from "node:assert/strict";

// In-memory contract fixture for role-run isolation (B4.1):
// trusted control-plane record, durable (revision, controllerEpoch) CAS, monotonic state
// machine active -> fenced -> deleting -> deleted, control-plane pull / receipt verification,
// and UID-bound idempotent cleanup. No real storage, filesystem, k8s, or OpenShell operations.
const IDLE_MS = 30 * 60 * 1000;
const RESOURCE_KINDS = ["sandbox", "pvc"];
const STATE_ORDER = { active: 0, fenced: 1, deleting: 2, deleted: 3 };

function createCluster() {
  const objects = new Map();
  const deleted = [];
  return {
    objects,
    deleted,
    put(kind, name, uid, { prime = false } = {}) {
      objects.set(`${kind}/${name}`, { kind, name, uid, prime });
    },
    get(kind, name) {
      return objects.get(`${kind}/${name}`);
    },
    has(kind, name) {
      return objects.has(`${kind}/${name}`);
    },
    replace(kind, name, uid) {
      const key = `${kind}/${name}`;
      const prev = objects.get(key);
      objects.set(key, { ...prev, uid });
    },
    delete(kind, name, uid) {
      const key = `${kind}/${name}`;
      const obj = objects.get(key);
      if (!obj) return { status: "missing" };
      if (obj.uid !== uid) return { status: "uid_mismatch", actualUid: obj.uid };
      objects.delete(key);
      deleted.push({ kind, name, uid });
      return { status: "deleted" };
    },
  };
}

function sameReceipt(a, b) {
  return JSON.stringify({
    runId: a.runId,
    generation: a.generation,
    sessions: [...a.sessions].sort(),
    transcriptRef: a.transcriptRef,
  }) === JSON.stringify({
    runId: b.runId,
    generation: b.generation,
    sessions: [...b.sessions].sort(),
    transcriptRef: b.transcriptRef,
  });
}

// Control-plane pull verification: the control plane pulls archive state for the run and
// compares it to the durable receipt (runId, generation, full session set, transcriptRef).
// Worker claims are never trusted directly.
function defaultArchiveVerifier(receipt) {
  return {
    ok: true,
    runId: receipt.runId,
    generation: receipt.generation,
    sessions: [...receipt.sessions],
    transcriptRef: receipt.transcriptRef,
  };
}

function createController({
  state = { records: {}, tombstones: {}, alerts: [], appliedCallbacks: {}, nextAlertId: 1 },
  cluster = createCluster(),
  clock = { now: 1_000_000 },
  archiveVerifier = defaultArchiveVerifier,
  controllerId = "controller-a",
} = {}) {
  const controller = {
    controllerId,
    state,
    cluster,
    clock,
    archiveVerifier,
    events: [],
    raiseAlert(kind, runId, detail = {}) {
      const alert = { id: state.nextAlertId++, kind, runId, detail, at: clock.now };
      state.alerts.push(alert);
      return alert;
    },
    exportState() {
      return JSON.parse(JSON.stringify(state));
    },
    // Compare-and-swap on the durable control-plane record. Every cleanup/archive state write
    // must pin both expectedRevision and (when fenced) the owning controllerEpoch.
    cas(runId, expectedRevision, mutate, { controllerEpoch } = {}) {
      const rec = state.records[runId];
      if (!rec) return { ok: false, code: "missing_record" };
      if (rec.revision !== expectedRevision) {
        return { ok: false, code: "revision_conflict", revision: rec.revision };
      }
      if (controllerEpoch !== undefined && rec.controllerEpoch !== controllerEpoch) {
        return {
          ok: false,
          code: "stale_controller",
          revision: rec.revision,
          controllerEpoch: rec.controllerEpoch,
        };
      }
      const next = mutate({ ...rec });
      if (!next) return { ok: false, code: "rejected" };
      // State transitions are strictly monotonic: active -> fenced -> deleting -> deleted.
      if (STATE_ORDER[next.state] === undefined ||
          STATE_ORDER[next.state] < STATE_ORDER[rec.state]) {
        return { ok: false, code: "illegal_transition" };
      }
      next.revision = rec.revision + 1;
      state.records[runId] = next;
      return { ok: true, record: next };
    },
    // Seeds a persisted receipt row through CAS (test setup only).
    seedReceipt(runId, receipt) {
      const rec = state.records[runId];
      if (!rec) return { ok: false, code: "missing_record" };
      return controller.cas(runId, rec.revision, (cur) => {
        cur.archiveReceipt = receipt ? { ...receipt, sessions: [...receipt.sessions].sort() } : null;
        return cur;
      }, { controllerEpoch: rec.controllerEpoch });
    },
    registerRun({
      runId,
      caller = "pi-web",
      taskKey = "task-1",
      sessions = ["s1", "s2"],
      sandboxName = `sbx-${runId}`,
      pvcName = `pvc-${runId}`,
      sandboxUid = `uid-sbx-${runId}`,
      pvcUid = `uid-pvc-${runId}`,
      primeStorage = false,
      prime = false,
    }) {
      cluster.put("sandbox", sandboxName, sandboxUid, { prime });
      cluster.put("pvc", pvcName, pvcUid, { prime });
      const record = {
        runId,
        binding: { caller, taskKey, primeStorage },
        revision: 1,
        generation: 1,
        sessions: [...sessions],
        activity: "known",
        clockUncertain: false,
        activeTurn: false,
        state: "active",
        lastUsedAt: clock.now,
        resourceNames: { sandbox: sandboxName, pvc: pvcName },
        uids: { sandbox: sandboxUid, pvc: pvcUid },
        archiveReceipt: null,
        transcriptRef: null,
        controllerEpoch: 0,
        deletedUids: [],
      };
      state.records[runId] = record;
      return record;
    },
    beginTurn(runId) {
      const rec = state.records[runId];
      rec.activeTurn = true;
      return rec;
    },
    endTurn(runId) {
      const rec = state.records[runId];
      rec.activeTurn = false;
      rec.lastUsedAt = clock.now;
      return rec;
    },
    // A late worker write: bumps generation and drops any prior archive receipt, but never
    // reopens a fenced run and never touches a deleting/deleted run.
    lateWrite(runId, note = "late write") {
      const rec = state.records[runId];
      if (!rec || rec.state === "deleted") {
        controller.raiseAlert("late_write_rejected", runId, {
          note,
          state: rec ? rec.state : "missing",
        });
        return { ok: false, code: "unknown_run" };
      }
      if (rec.state === "deleting") {
        // A half-deleted run must never be reopened for follow-up dispatch.
        controller.events.push({
          type: "late_write_anomaly",
          runId,
          note,
          state: rec.state,
        });
        controller.raiseAlert("late_write_during_delete", runId, { note, state: rec.state });
        return { ok: false, code: "late_write_during_delete", state: rec.state };
      }
      const wasFenced = rec.state === "fenced";
      const res = controller.cas(runId, rec.revision, (cur) => {
        cur.generation += 1;
        cur.archiveReceipt = null;
        cur.lastUsedAt = clock.now;
        return cur; // state is left monotonic ("active" or "fenced")
      }, { controllerEpoch: rec.controllerEpoch });
      if (!res.ok) return res;
      if (wasFenced) {
        // Cleanup stays blocked and disk is retained until a receipt for the new generation lands.
        controller.raiseAlert("late_write_after_fence", runId, {
          note,
          generation: res.record.generation,
          state: res.record.state,
        });
      }
      controller.events.push({
        type: "late_write",
        runId,
        note,
        generation: res.record.generation,
        state: res.record.state,
      });
      return { ok: true, record: res.record };
    },
    fence(runId, expectedRevision) {
      const rec = state.records[runId];
      if (!rec) return { ok: false, code: "missing_record" };
      if (rec.activeTurn) return { ok: false, code: "active_turn" };
      const res = controller.cas(runId, expectedRevision, (cur) => {
        if (cur.state !== "active") return null;
        cur.state = "fenced";
        cur.controllerEpoch += 1;
        cur.fencedBy = controllerId;
        return cur;
      });
      if (!res.ok && res.code === "rejected") return { ok: false, code: "not_active" };
      return res;
    },
    // Idle sweep: only fences runs idle beyond IDLE_MS; the 2-hour execution cutoff is not
    // deletion permission and is intentionally not used here.
    sweepIdle() {
      const fenced = [];
      for (const rec of Object.values(state.records)) {
        if (rec.state !== "active" || rec.activeTurn) continue;
        if (clock.now - rec.lastUsedAt < IDLE_MS) continue;
        const res = controller.fence(rec.runId, rec.revision);
        if (res.ok) fenced.push(rec.runId);
      }
      return fenced;
    },
    applyArchiveCallback(
      runId,
      receipt,
      { expectedRevision, callbackId, controllerEpoch } = {},
    ) {
      const rec = state.records[runId];
      if (!rec) return { ok: false, code: "missing_record" };
      if (rec.state === "deleted") return { ok: false, code: "already_deleted", revision: rec.revision };

      const needsEpoch = rec.state === "fenced" || rec.state === "deleting";
      if (needsEpoch && controllerEpoch === undefined) {
        controller.raiseAlert("archive_save_rejected", runId, { code: "missing_controller_epoch" });
        return { ok: false, code: "missing_controller_epoch", revision: rec.revision };
      }
      // A superseded controller can never overwrite the newer controller's record.
      if (controllerEpoch !== undefined && rec.controllerEpoch !== controllerEpoch) {
        controller.raiseAlert("archive_save_rejected", runId, {
          code: "stale_controller",
          expectedEpoch: controllerEpoch,
          actualEpoch: rec.controllerEpoch,
        });
        return {
          ok: false,
          code: "stale_controller",
          revision: rec.revision,
          controllerEpoch: rec.controllerEpoch,
        };
      }

      if (callbackId && state.appliedCallbacks[callbackId]) {
        return { ok: true, applied: false, code: "duplicate_callback", revision: rec.revision };
      }
      if (receipt.runId !== runId) return { ok: false, code: "mismatched_run" };
      const existing = rec.archiveReceipt;
      if (existing && existing.generation === receipt.generation) {
        if (sameReceipt(existing, receipt)) {
          if (callbackId) state.appliedCallbacks[callbackId] = true;
          return { ok: true, applied: false, code: "already_applied", revision: rec.revision };
        }
        controller.raiseAlert("conflicting_receipt", runId, { generation: receipt.generation });
        return { ok: false, code: "conflicting_receipt", revision: rec.revision };
      }
      if (receipt.generation !== rec.generation) {
        controller.raiseAlert("stale_receipt_rejected", runId, {
          claimed: receipt.generation,
          current: rec.generation,
        });
        return { ok: false, code: "stale_generation", revision: rec.revision };
      }

      // Write through CAS on (expectedRevision, controllerEpoch); never mutate eagerly.
      const res = controller.cas(
        runId,
        expectedRevision ?? rec.revision,
        (cur) => {
          if (cur.state === "deleted") return null;
          if (needsEpoch && cur.controllerEpoch !== controllerEpoch) return null;
          cur.archiveReceipt = { ...receipt, sessions: [...receipt.sessions].sort() };
          return cur;
        },
        needsEpoch ? { controllerEpoch } : { controllerEpoch: rec.controllerEpoch },
      );
      if (!res.ok) {
        if (res.code === "rejected") {
          controller.raiseAlert("archive_save_rejected", runId, { code: "state_changed" });
          return {
            ok: false,
            code: "archive_save_rejected",
            revision: state.records[runId]?.revision,
          };
        }
        controller.raiseAlert("archive_save_rejected", runId, {
          code: res.code,
          revision: res.revision,
        });
        // Failed archive saves keep the run fenced and retain disk; never reopen to active.
        return { ok: false, code: res.code, revision: res.revision };
      }
      if (callbackId) state.appliedCallbacks[callbackId] = true;
      return { ok: true, applied: true, revision: res.record.revision };
    },
    admitFollowUp(runId, { expectedRevision, taskKey, followUpId = "f1" } = {}) {
      const rec = state.records[runId];
      if (!rec) {
        const tomb = state.tombstones[runId];
        return { ok: false, code: tomb ? "run_expired" : "unknown_run" };
      }
      if (rec.state === "fenced" || rec.state === "deleting" || rec.state === "deleted") {
        return { ok: false, code: "run_expired" };
      }
      if (taskKey !== rec.binding.taskKey) {
        controller.raiseAlert("cross_task_followup", runId, { taskKey });
        return { ok: false, code: "different_task" };
      }
      const priorReceipt = rec.archiveReceipt;
      const priorGeneration = rec.generation;
      const res = controller.cas(runId, expectedRevision ?? rec.revision, (cur) => {
        if (cur.state !== "active") return null;
        cur.archiveReceipt = null;
        cur.generation += 1;
        cur.lastUsedAt = clock.now;
        return cur;
      });
      if (!res.ok) {
        if (res.code === "rejected" && state.records[runId].state !== "active") {
          return { ok: false, code: "run_expired" };
        }
        return res;
      }
      // Dispatch happens only after the invalidation + lastUsedAt extension are persisted.
      const atDispatch = state.records[runId];
      controller.events.push({
        type: "followup_dispatch",
        runId,
        followUpId,
        priorReceipt,
        priorGeneration,
        receiptAtDispatch: atDispatch.archiveReceipt,
        generationAtDispatch: atDispatch.generation,
        lastUsedAt: atDispatch.lastUsedAt,
      });
      return { ok: true, record: atDispatch };
    },
    resumeCleanup(runId) {
      const rec = state.records[runId];
      if (!rec) return { ok: false, code: state.tombstones[runId] ? "already_deleted" : "missing_record" };
      if (rec.state === "deleted") return { ok: true, code: "already_deleted", record: rec };
      if (rec.state !== "fenced" && rec.state !== "deleting") {
        return { ok: false, code: "not_fenced" };
      }
      const res = controller.cas(runId, rec.revision, (cur) => {
        if (cur.state !== "fenced" && cur.state !== "deleting") return null;
        cur.controllerEpoch += 1;
        cur.fencedBy = controllerId;
        cur.state = "deleting";
        return cur;
      });
      return res.ok ? { ok: true, code: "resumed", record: res.record } : res;
    },
    async reap(runId, { controllerEpoch, haltAfter = null } = {}) {
      const rec = state.records[runId];
      const tomb = state.tombstones[runId];
      if (!rec) {
        if (tomb) return { ok: true, deleted: [], retained: false, reasons: ["already_deleted"] };
        controller.raiseAlert("missing_record", runId);
        return { ok: false, deleted: [], retained: true, reasons: ["missing_record"] };
      }
      if (rec.state === "deleted") {
        return { ok: true, deleted: [], retained: false, reasons: ["already_deleted"] };
      }
      const reasons = [];
      if (rec.state !== "fenced" && rec.state !== "deleting") reasons.push("not_fenced");
      if (rec.activeTurn) reasons.push("active_turn");
      if (rec.activity !== "known" || rec.clockUncertain) reasons.push("unknown_activity");
      if (rec.controllerEpoch === 0 || controllerEpoch !== rec.controllerEpoch) {
        reasons.push("stale_controller");
      }

      const receipt = rec.archiveReceipt;
      let verified = null;
      if (!receipt) {
        reasons.push("missing_receipt");
      } else if (!receipt.transcriptRef) {
        reasons.push("missing_transcript");
      } else {
        // Control-plane pull: pull archive state and verify it against the durable receipt.
        try {
          verified = await archiveVerifier(receipt);
        } catch (err) {
          verified = null;
          reasons.push("unreadable_receipt");
          controller.raiseAlert("archive_unreadable", runId, { message: String(err?.message || err) });
        }
        if (!verified && !reasons.includes("unreadable_receipt")) reasons.push("unreadable_receipt");
        if (verified) {
          if (verified.runId !== runId || receipt.runId !== runId) reasons.push("mismatched_run");
          if (verified.generation !== rec.generation || receipt.generation !== rec.generation) {
            reasons.push("stale_generation");
          }
          const expected = [...rec.sessions].sort();
          const actual = [...(verified.sessions || [])].sort();
          const unique = new Set(actual);
          if (actual.length !== unique.size || actual.length !== expected.length ||
              actual.some((s, i) => s !== expected[i])) {
            reasons.push("incomplete_sessions");
          }
        }
      }

      // Pre-flight resource checks: never delete anything unless both UIDs match and no prime.
      const planned = [];
      for (const kind of RESOURCE_KINDS) {
        const name = rec.resourceNames[kind];
        const uid = rec.uids[kind];
        const obj = cluster.get(kind, name);
        if (!obj) continue; // already removed in a partial cleanup pass
        if (obj.prime || rec.binding.primeStorage) {
          reasons.push("prime_protected");
          continue;
        }
        if (obj.uid !== uid) {
          reasons.push(`uid_mismatch:${kind}`);
          continue;
        }
        planned.push({ kind, name, uid });
      }

      if (reasons.length) {
        controller.raiseAlert("cleanup_blocked", runId, { reasons });
        const result = { ok: false, deleted: [], retained: true, reasons };
        if (reasons.includes("stale_controller")) result.code = "stale_controller";
        return result;
      }

      let expectedRevision = rec.revision;
      const deleted = [];
      for (const target of planned) {
        // A newer controller may have claimed the fence: abort before deleting anything else.
        const owner = state.records[runId];
        if (!owner) {
          controller.raiseAlert("missing_record", runId);
          return { ok: false, deleted, retained: true, reasons: ["missing_record"], code: "missing_record" };
        }
        if (owner.revision !== expectedRevision) {
          controller.raiseAlert("stale_controller", runId, {
            phase: "pre_delete",
            expectedRevision,
            actualRevision: owner.revision,
          });
          return {
            ok: false,
            deleted,
            retained: true,
            reasons: ["revision_conflict"],
            code: "revision_conflict",
          };
        }
        if (owner.controllerEpoch !== controllerEpoch) {
          controller.raiseAlert("stale_controller", runId, {
            phase: "pre_delete",
            expectedEpoch: controllerEpoch,
            actualEpoch: owner.controllerEpoch,
          });
          return {
            ok: false,
            deleted,
            retained: true,
            reasons: ["stale_controller"],
            code: "stale_controller",
          };
        }
        const res = cluster.delete(target.kind, target.name, target.uid);
        if (res.status !== "deleted") {
          controller.raiseAlert("cleanup_delete_failed", runId, { target, status: res.status });
          return { ok: false, deleted, retained: true, reasons: [`delete_${res.status}`] };
        }
        deleted.push(target);
        // Record the deleted UID through CAS on (expectedRevision, controllerEpoch).
        const write = controller.cas(
          runId,
          expectedRevision,
          (cur) => {
            if (cur.controllerEpoch !== controllerEpoch) return null;
            if (cur.state !== "fenced" && cur.state !== "deleting") return null;
            cur.state = "deleting";
            cur.deletedUids = [...(cur.deletedUids || []), target.uid];
            return cur;
          },
          { controllerEpoch },
        );
        if (!write.ok) {
          controller.raiseAlert("stale_controller", runId, {
            phase: "record_delete",
            code: write.code,
            target,
          });
          return {
            ok: false,
            deleted,
            retained: true,
            reasons: [write.code],
            code: write.code,
          };
        }
        expectedRevision = write.record.revision;
        if (haltAfter === target.kind) {
          const err = new Error(`simulated controller crash after ${target.kind}`);
          err.crash = true;
          throw err;
        }
      }

      // Final transition to deleted + tombstone also goes through CAS on both keys.
      const finalize = controller.cas(
        runId,
        expectedRevision,
        (cur) => {
          if (cur.controllerEpoch !== controllerEpoch) return null;
          if (cur.state !== "fenced" && cur.state !== "deleting") return null;
          cur.state = "deleted";
          cur.tombstone = true;
          cur.transcriptRef = verified.transcriptRef;
          return cur;
        },
        { controllerEpoch },
      );
      if (!finalize.ok) {
        controller.raiseAlert("stale_controller", runId, {
          phase: "finalize",
          code: finalize.code,
        });
        return {
          ok: false,
          deleted,
          retained: true,
          reasons: [finalize.code],
          code: finalize.code,
        };
      }
      state.tombstones[runId] = {
        runId,
        transcriptRef: verified.transcriptRef,
        deletedAt: clock.now,
        uids: { ...finalize.record.uids },
        deletedUids: [...finalize.record.deletedUids],
      };
      return { ok: true, deleted, retained: false, reasons: [] };
    },
  };
  return controller;
}

function restoreController(original, { controllerId, cluster = original.cluster, clock = original.clock, archiveVerifier = original.archiveVerifier } = {}) {
  return createController({
    state: original.exportState(),
    cluster,
    clock,
    archiveVerifier,
    controllerId,
  });
}

function findAlerts(controller, kind) {
  return controller.state.alerts.filter((a) => a.kind === kind);
}

test("1. late writes: active turn and fenced post-archive write block storage deletion", async () => {
  const clock = { now: 2_000_000 };
  const cluster = createCluster();
  const cp = createController({ cluster, clock });
  cp.registerRun({ runId: "run-1" });

  // Active turn: fence refused, reap refuses, disk retained.
  cp.beginTurn("run-1");
  const fenceDuringTurn = cp.fence("run-1", cp.state.records["run-1"].revision);
  assert.equal(fenceDuringTurn.ok, false);
  assert.equal(fenceDuringTurn.code, "active_turn");
  const reapDuringTurn = await cp.reap("run-1", { controllerEpoch: cp.state.records["run-1"].controllerEpoch });
  assert.equal(reapDuringTurn.ok, false);
  assert.equal(reapDuringTurn.retained, true);
  assert.ok(reapDuringTurn.reasons.includes("active_turn"));
  assert.equal(cluster.has("sandbox", "sbx-run-1"), true);
  assert.equal(cluster.has("pvc", "pvc-run-1"), true);
  assert.equal(cluster.deleted.length, 0);
  cp.endTurn("run-1");

  // Fence, save a valid archive receipt, then a post-archive late write invalidates it.
  const fenced = cp.fence("run-1", cp.state.records["run-1"].revision);
  assert.equal(fenced.ok, true);
  const genAfterFence = cp.state.records["run-1"].generation;
  const saved = cp.applyArchiveCallback(
    "run-1",
    { runId: "run-1", generation: genAfterFence, sessions: ["s1", "s2"], transcriptRef: "archive://run-1/gen1" },
    {
      expectedRevision: cp.state.records["run-1"].revision,
      controllerEpoch: cp.state.records["run-1"].controllerEpoch,
      callbackId: "cb-1",
    },
  );
  assert.equal(saved.ok, true);
  assert.equal(saved.applied, true);

  // Monotonic: a late drain write during fenced keeps state=fenced, bumps generation,
  // clears the receipt, and raises an alert so cleanup stays blocked and disk is retained.
  const late = cp.lateWrite("run-1", "worker wrote after archive");
  assert.equal(late.ok, true);
  assert.equal(late.record.generation, genAfterFence + 1);
  assert.equal(late.record.archiveReceipt, null);
  assert.equal(late.record.state, "fenced");
  assert.ok(findAlerts(cp, "late_write_after_fence").length >= 1);

  // A fenced run never reopens: follow-ups are still rejected as run_expired.
  const lateFollowUp = cp.admitFollowUp("run-1", { taskKey: "task-1", followUpId: "f-late-fenced" });
  assert.equal(lateFollowUp.ok, false);
  assert.equal(lateFollowUp.code, "run_expired");
  assert.equal(cp.events.filter((e) => e.type === "followup_dispatch").length, 0);
  assert.equal(cp.state.records["run-1"].state, "fenced");

  const reapAfterLate = await cp.reap("run-1", { controllerEpoch: cp.state.records["run-1"].controllerEpoch });
  assert.equal(reapAfterLate.ok, false);
  assert.equal(reapAfterLate.retained, true);
  assert.ok(reapAfterLate.reasons.includes("missing_receipt"));
  assert.equal(cluster.has("sandbox", "sbx-run-1"), true);
  assert.equal(cluster.has("pvc", "pvc-run-1"), true);
  assert.equal(cluster.deleted.length, 0);
  assert.equal(cp.state.tombstones["run-1"], undefined);
  assert.ok(findAlerts(cp, "cleanup_blocked").length >= 1);

  // Fencing is not repeatable on an already-fenced run, and replaying the old receipt is
  // rejected as stale_generation because the late write bumped the generation.
  const refence = cp.fence("run-1", cp.state.records["run-1"].revision);
  assert.equal(refence.ok, false);
  assert.equal(refence.code, "not_active");
  const staleReplay = cp.applyArchiveCallback(
    "run-1",
    { runId: "run-1", generation: genAfterFence, sessions: ["s1", "s2"], transcriptRef: "archive://run-1/gen1" },
    {
      expectedRevision: cp.state.records["run-1"].revision,
      controllerEpoch: cp.state.records["run-1"].controllerEpoch,
      callbackId: "cb-1b",
    },
  );
  assert.equal(staleReplay.ok, false);
  assert.equal(staleReplay.code, "stale_generation");
  assert.equal(cp.state.records["run-1"].state, "fenced");
  assert.equal(cp.state.records["run-1"].archiveReceipt, null);
  const reapNoNewReceipt = await cp.reap("run-1", { controllerEpoch: cp.state.records["run-1"].controllerEpoch });
  assert.equal(reapNoNewReceipt.ok, false);
  assert.equal(reapNoNewReceipt.retained, true);
  assert.equal(cluster.deleted.length, 0);
  assert.equal(cluster.has("sandbox", "sbx-run-1"), true);
  assert.equal(cluster.has("pvc", "pvc-run-1"), true);
});

test("2. control-plane pull verification: missing/unreadable/mismatched receipts retain storage and alert", async () => {
  const cases = [
    {
      name: "missing receipt",
      receipt: null,
      expectReason: "missing_receipt",
      expectAlert: "cleanup_blocked",
    },
    {
      name: "unreadable archive pull",
      receipt: { runId: "run-2", generation: 1, sessions: ["s1", "s2"], transcriptRef: "archive://run-2/g1" },
      verifier: () => { throw new Error("control-plane archive pull unavailable"); },
      expectReason: "unreadable_receipt",
      expectAlert: "archive_unreadable",
    },
    {
      name: "wrong runId",
      receipt: { runId: "run-other", generation: 1, sessions: ["s1", "s2"], transcriptRef: "archive://run-2/g1" },
      expectReason: "mismatched_run",
      expectAlert: "cleanup_blocked",
    },
    {
      name: "incomplete session set",
      receipt: { runId: "run-2", generation: 1, sessions: ["s1"], transcriptRef: "archive://run-2/g1" },
      expectReason: "incomplete_sessions",
      expectAlert: "cleanup_blocked",
    },
    {
      name: "stale generation",
      receipt: { runId: "run-2", generation: 0, sessions: ["s1", "s2"], transcriptRef: "archive://run-2/g0" },
      expectReason: "stale_generation",
      expectAlert: "cleanup_blocked",
    },
  ];

  for (const c of cases) {
    const clock = { now: 3_000_000 };
    const cluster = createCluster();
    const cp = createController({
      cluster,
      clock,
      archiveVerifier: c.verifier || defaultArchiveVerifier,
    });
    cp.registerRun({ runId: "run-2" });
    // Fence so the only blocking reason is the receipt itself.
    const fenced = cp.fence("run-2", cp.state.records["run-2"].revision);
    assert.equal(fenced.ok, true, c.name);
    if (c.receipt) cp.seedReceipt("run-2", c.receipt);

    const result = await cp.reap("run-2", { controllerEpoch: cp.state.records["run-2"].controllerEpoch });
    assert.equal(result.ok, false, c.name);
    assert.equal(result.retained, true, c.name);
    assert.equal(result.deleted.length, 0, c.name);
    assert.ok(result.reasons.includes(c.expectReason), `${c.name}: reasons=${result.reasons}`);
    assert.ok(!result.reasons.includes("not_fenced"), `${c.name}: should be fenced`);
    assert.ok(findAlerts(cp, c.expectAlert).length >= 1, `${c.name}: expected alert ${c.expectAlert}`);
    // Negative assertions: nothing deleted, no tombstone, storage still present.
    assert.equal(cluster.has("sandbox", "sbx-run-2"), true, c.name);
    assert.equal(cluster.has("pvc", "pvc-run-2"), true, c.name);
    assert.equal(cluster.deleted.length, 0, c.name);
    assert.equal(cp.state.tombstones["run-2"], undefined, c.name);
    assert.equal(cp.state.records["run-2"].state, "fenced", c.name);
    assert.equal(cp.state.records["run-2"].deletedUids.length, 0, c.name);
  }

  // A control-plane-verified receipt for the exact run/sessions/generation then succeeds.
  const clock = { now: 3_100_000 };
  const cluster = createCluster();
  const cp = createController({ cluster, clock });
  cp.registerRun({ runId: "run-2" });
  cp.fence("run-2", cp.state.records["run-2"].revision);
  const saved = cp.applyArchiveCallback(
    "run-2",
    { runId: "run-2", generation: 1, sessions: ["s1", "s2"], transcriptRef: "archive://run-2/g1" },
    {
      expectedRevision: cp.state.records["run-2"].revision,
      controllerEpoch: cp.state.records["run-2"].controllerEpoch,
      callbackId: "cb-ok",
    },
  );
  assert.equal(saved.ok, true);
  const ok = await cp.reap("run-2", { controllerEpoch: cp.state.records["run-2"].controllerEpoch });
  assert.equal(ok.ok, true);
  assert.equal(ok.retained, false);
  assert.equal(cluster.deleted.length, 2);
  assert.equal(cp.state.records["run-2"].state, "deleted");
  assert.ok(cp.state.tombstones["run-2"]);
  assert.equal(cp.state.tombstones["run-2"].transcriptRef, "archive://run-2/g1");
});

test("3. controller restart mid-cleanup resumes idempotently by UID and protects replacements/primes", async () => {
  const clock = { now: 4_000_000 };
  const cluster = createCluster();
  const cpA = createController({ cluster, clock, controllerId: "controller-a" });
  cpA.registerRun({ runId: "run-3" });
  cpA.fence("run-3", cpA.state.records["run-3"].revision);
  cpA.applyArchiveCallback(
    "run-3",
    { runId: "run-3", generation: 1, sessions: ["s1", "s2"], transcriptRef: "archive://run-3/g1" },
    {
      expectedRevision: cpA.state.records["run-3"].revision,
      controllerEpoch: cpA.state.records["run-3"].controllerEpoch,
      callbackId: "cb-3",
    },
  );
  const epochA = cpA.state.records["run-3"].controllerEpoch;

  // Crash after sandbox deletion, before PVC deletion: partial state persisted.
  await assert.rejects(
    () => cpA.reap("run-3", { controllerEpoch: epochA, haltAfter: "sandbox" }),
    /simulated controller crash after sandbox/,
  );
  assert.equal(cluster.has("sandbox", "sbx-run-3"), false);
  assert.equal(cluster.has("pvc", "pvc-run-3"), true);
  assert.equal(cluster.deleted.length, 1);
  assert.equal(cluster.deleted[0].kind, "sandbox");
  assert.equal(cpA.state.records["run-3"].state, "deleting");
  assert.deepEqual(cpA.state.records["run-3"].deletedUids, ["uid-sbx-run-3"]);
  assert.equal(cpA.state.tombstones["run-3"], undefined);

  // Restart: a new controller instance over the same persisted durable store.
  const cpB = restoreController(cpA, { controllerId: "controller-b" });
  assert.equal(cpB.state.records["run-3"].state, "deleting");

  // Resumed controller claims the fence by bumping epoch, then cleans exact remaining UID.
  const resumed = cpB.resumeCleanup("run-3");
  assert.equal(resumed.ok, true);
  assert.equal(resumed.code, "resumed");
  const epochB = cpB.state.records["run-3"].controllerEpoch;
  assert.ok(epochB > epochA);

  // A zombie old controller presenting its stale epoch is fenced out.
  const staleController = await cpB.reap("run-3", { controllerEpoch: epochA });
  assert.equal(staleController.ok, false);
  assert.equal(staleController.retained, true);
  assert.ok(staleController.reasons.includes("stale_controller"));
  assert.equal(cluster.has("pvc", "pvc-run-3"), true);
  assert.equal(cluster.deleted.length, 1);

  const finished = await cpB.reap("run-3", { controllerEpoch: epochB });
  assert.equal(finished.ok, true);
  assert.equal(finished.retained, false);
  assert.deepEqual(finished.deleted.map((d) => [d.kind, d.uid]), [["pvc", "uid-pvc-run-3"]]);
  // Sandbox was not deleted a second time.
  assert.equal(cluster.deleted.length, 2);
  assert.equal(cluster.deleted.filter((d) => d.kind === "sandbox").length, 1);
  assert.equal(cluster.has("pvc", "pvc-run-3"), false);
  // Tombstone + transcript pointer preserved across restart.
  assert.equal(cpB.state.tombstones["run-3"].transcriptRef, "archive://run-3/g1");
  assert.equal(cpB.state.tombstones["run-3"].runId, "run-3");
  assert.deepEqual(cpB.state.tombstones["run-3"].deletedUids, ["uid-sbx-run-3", "uid-pvc-run-3"]);
  // Second resume/reap is an idempotent no-op.
  const again = await cpB.reap("run-3", { controllerEpoch: epochB });
  assert.equal(again.ok, true);
  assert.deepEqual(again.reasons, ["already_deleted"]);
  assert.equal(cluster.deleted.length, 2);

  // Replacement run reusing the same names with new UIDs: never deleted.
  const cluster2 = createCluster();
  const cpC = createController({ cluster: cluster2, clock, controllerId: "c" });
  cpC.registerRun({ runId: "run-3b" });
  cpC.fence("run-3b", cpC.state.records["run-3b"].revision);
  cpC.applyArchiveCallback(
    "run-3b",
    { runId: "run-3b", generation: 1, sessions: ["s1", "s2"], transcriptRef: "archive://run-3b/g1" },
    {
      expectedRevision: cpC.state.records["run-3b"].revision,
      controllerEpoch: cpC.state.records["run-3b"].controllerEpoch,
      callbackId: "cb-3b",
    },
  );
  // Name reuse for both sandbox and PVC with brand-new UIDs.
  cluster2.replace("sandbox", "sbx-run-3b", "uid-sbx-replacement");
  cluster2.replace("pvc", "pvc-run-3b", "uid-pvc-replacement");
  const replacementReap = await cpC.reap("run-3b", { controllerEpoch: cpC.state.records["run-3b"].controllerEpoch });
  assert.equal(replacementReap.ok, false);
  assert.equal(replacementReap.retained, true);
  assert.ok(replacementReap.reasons.includes("uid_mismatch:sandbox"));
  assert.ok(replacementReap.reasons.includes("uid_mismatch:pvc"));
  assert.equal(cluster2.get("sandbox", "sbx-run-3b").uid, "uid-sbx-replacement");
  assert.equal(cluster2.get("pvc", "pvc-run-3b").uid, "uid-pvc-replacement");
  assert.equal(cluster2.deleted.length, 0);
  assert.equal(cpC.state.records["run-3b"].state, "fenced");

  // Prime-owned storage is never targeted.
  const cluster3 = createCluster();
  const cpD = createController({ cluster: cluster3, clock, controllerId: "d" });
  cpD.registerRun({ runId: "run-3c", prime: true });
  cpD.fence("run-3c", cpD.state.records["run-3c"].revision);
  cpD.applyArchiveCallback(
    "run-3c",
    { runId: "run-3c", generation: 1, sessions: ["s1", "s2"], transcriptRef: "archive://run-3c/g1" },
    {
      expectedRevision: cpD.state.records["run-3c"].revision,
      controllerEpoch: cpD.state.records["run-3c"].controllerEpoch,
      callbackId: "cb-3c",
    },
  );
  const primeReap = await cpD.reap("run-3c", { controllerEpoch: cpD.state.records["run-3c"].controllerEpoch });
  assert.equal(primeReap.ok, false);
  assert.equal(primeReap.retained, true);
  assert.ok(primeReap.reasons.includes("prime_protected"));
  assert.equal(cluster3.has("sandbox", "sbx-run-3c"), true);
  assert.equal(cluster3.has("pvc", "pvc-run-3c"), true);
  assert.equal(cluster3.deleted.length, 0);

  // Missing control-plane record with no tombstone blocks cleanup and alerts.
  const cpE = createController({ cluster: createCluster(), clock, controllerId: "e" });
  const missing = await cpE.reap("ghost-run", { controllerEpoch: 1 });
  assert.equal(missing.ok, false);
  assert.equal(missing.retained, true);
  assert.deepEqual(missing.reasons, ["missing_record"]);
  assert.ok(findAlerts(cpE, "missing_record").length >= 1);
});

test("4. CAS serialization: duplicate archive callbacks idempotent; follow-up vs expiry race", async () => {
  const clock = { now: 5_000_000 };
  const cluster = createCluster();
  const cp = createController({ cluster, clock });

  // --- Duplicate archive callback ---
  cp.registerRun({ runId: "run-4" });
  cp.fence("run-4", cp.state.records["run-4"].revision);
  const epoch4 = cp.state.records["run-4"].controllerEpoch;
  const receipt = { runId: "run-4", generation: 1, sessions: ["s1", "s2"], transcriptRef: "archive://run-4/g1" };
  const revBefore = cp.state.records["run-4"].revision;
  const first = cp.applyArchiveCallback("run-4", receipt, { expectedRevision: revBefore, controllerEpoch: epoch4, callbackId: "cb-dup" });
  assert.equal(first.ok, true);
  assert.equal(first.applied, true);
  const revAfterFirst = cp.state.records["run-4"].revision;
  assert.equal(revAfterFirst, revBefore + 1);

  // Same callbackId replayed: idempotent, no revision bump, no alert.
  const duplicateId = cp.applyArchiveCallback("run-4", receipt, { expectedRevision: revBefore, controllerEpoch: epoch4, callbackId: "cb-dup" });
  assert.equal(duplicateId.ok, true);
  assert.equal(duplicateId.applied, false);
  assert.equal(duplicateId.code, "duplicate_callback");
  assert.equal(cp.state.records["run-4"].revision, revAfterFirst);
  // New callbackId, identical payload: already_applied, still no mutation.
  const duplicatePayload = cp.applyArchiveCallback("run-4", receipt, { expectedRevision: revBefore, controllerEpoch: epoch4, callbackId: "cb-dup-2" });
  assert.equal(duplicatePayload.ok, true);
  assert.equal(duplicatePayload.applied, false);
  assert.equal(duplicatePayload.code, "already_applied");
  assert.equal(cp.state.records["run-4"].revision, revAfterFirst);
  assert.equal(cp.state.alerts.length, 0);
  // Conflicting payload for the same generation is rejected and alerts.
  const conflict = cp.applyArchiveCallback(
    "run-4",
    { ...receipt, transcriptRef: "archive://run-4/g1-forged" },
    { expectedRevision: revAfterFirst, controllerEpoch: epoch4, callbackId: "cb-dup-3" },
  );
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, "conflicting_receipt");
  assert.equal(cp.state.records["run-4"].archiveReceipt.transcriptRef, "archive://run-4/g1");
  assert.equal(cp.state.records["run-4"].revision, revAfterFirst);
  assert.ok(findAlerts(cp, "conflicting_receipt").length >= 1);

  // Stale expectedRevision from a lagging caller is rejected without mutation.
  const staleCas = cp.applyArchiveCallback(
    "run-4",
    { runId: "run-4", generation: 1, sessions: ["s1", "s2"], transcriptRef: "archive://run-4/g1" },
    { expectedRevision: revBefore, controllerEpoch: epoch4, callbackId: "cb-dup-4" },
  );
  // Same payload + same generation still resolves idempotently before revision check.
  assert.equal(staleCas.ok, true);
  assert.equal(staleCas.applied, false);

  // --- Follow-up accepted before fencing invalidates prior receipt before dispatch ---
  const cp2 = createController({ cluster: createCluster(), clock: { now: 6_000_000 }, controllerId: "c2" });
  cp2.registerRun({ runId: "run-4b" });
  // An idle archive receipt may be recorded while the run is still active; a follow-up
  // accepted before the fence CAS lands must invalidate it before dispatch.
  const seeded = cp2.applyArchiveCallback(
    "run-4b",
    { runId: "run-4b", generation: 1, sessions: ["s1", "s2"], transcriptRef: "archive://run-4b/g1" },
    { expectedRevision: cp2.state.records["run-4b"].revision, callbackId: "cb-4b" },
  );
  assert.equal(seeded.ok, true);
  const recBefore = cp2.state.records["run-4b"];
  assert.equal(recBefore.state, "active");
  const priorReceipt = recBefore.archiveReceipt;
  assert.ok(priorReceipt, "fixture should hold a prior receipt before follow-up");
  const priorGeneration = recBefore.generation;
  const revBeforeFollowUp = recBefore.revision;
  const lastUsedBefore = recBefore.lastUsedAt;

  // Expiry sweep and follow-up race on the same revision: follow-up wins the CAS first.
  cp2.clock.now = lastUsedBefore + IDLE_MS + 1000; // idle enough that a sweep would fence
  const followUp = cp2.admitFollowUp("run-4b", { expectedRevision: revBeforeFollowUp, taskKey: "task-1", followUpId: "f-1" });
  assert.equal(followUp.ok, true);
  const dispatchEvent = cp2.events.find((e) => e.type === "followup_dispatch");
  assert.ok(dispatchEvent, "follow-up should dispatch");
  // Receipt invalidated BEFORE dispatch and lastUsedAt extended, generation bumped.
  assert.equal(dispatchEvent.priorReceipt.transcriptRef, "archive://run-4b/g1");
  assert.equal(dispatchEvent.priorGeneration, priorGeneration);
  assert.equal(dispatchEvent.receiptAtDispatch, null);
  assert.equal(dispatchEvent.generationAtDispatch, priorGeneration + 1);
  assert.equal(dispatchEvent.lastUsedAt, cp2.clock.now);
  assert.equal(cp2.state.records["run-4b"].archiveReceipt, null);
  assert.equal(cp2.state.records["run-4b"].generation, priorGeneration + 1);
  assert.equal(cp2.state.records["run-4b"].lastUsedAt, cp2.clock.now);
  assert.ok(cp2.clock.now - lastUsedBefore >= IDLE_MS);

  // Because lastUsed was extended, the idle sweep does not fence or clean it up.
  const swept = cp2.sweepIdle();
  assert.deepEqual(swept, []);
  assert.equal(cp2.state.records["run-4b"].state, "active");
  // The prior receipt cannot be used to delete the bumped generation.
  const reapAfterFollowUp = await cp2.reap("run-4b", { controllerEpoch: cp2.state.records["run-4b"].controllerEpoch });
  assert.equal(reapAfterFollowUp.ok, false);
  assert.equal(reapAfterFollowUp.retained, true);

  // --- Expired/fenced run rejects late follow-up; never resurrects or creates another task's run ---
  const createdBefore = Object.keys(cp2.state.records).length;
  const expiredFollowUp = cp2.admitFollowUp("run-4b", { taskKey: "task-1" });
  // run-4b is still active here, so fence it to make it expired.
  assert.equal(expiredFollowUp.ok, true); // sanity: active run still admits, then we fence it below
  // Fence with the latest revision and confirm late follow-ups are rejected.
  const fencedNow = cp2.fence("run-4b", cp2.state.records["run-4b"].revision);
  assert.equal(fencedNow.ok, true);
  cp2.events.length = 0;
  const rejected = cp2.admitFollowUp("run-4b", { taskKey: "task-1", followUpId: "f-late" });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, "run_expired");
  assert.equal(cp2.events.length, 0, "late follow-up must not dispatch");
  assert.equal(Object.keys(cp2.state.records).length, createdBefore, "must not create a new run");
  assert.equal(cp2.state.records["run-4b"].state, "fenced");
  // Never create a different task's run on expiry.
  const differentTaskExpired = cp2.admitFollowUp("run-4b", { taskKey: "task-other", followUpId: "f-other" });
  assert.equal(differentTaskExpired.ok, false);
  assert.equal(differentTaskExpired.code, "run_expired");
  assert.equal(Object.keys(cp2.state.records).length, createdBefore);
  // Different task on an active run is also rejected (no silent retarget).
  const cp3 = createController({ cluster: createCluster(), clock: { now: 7_000_000 }, controllerId: "c3" });
  cp3.registerRun({ runId: "run-4c", taskKey: "task-A" });
  const cp3Count = Object.keys(cp3.state.records).length;
  const crossTask = cp3.admitFollowUp("run-4c", { taskKey: "task-B" });
  assert.equal(crossTask.ok, false);
  assert.equal(crossTask.code, "different_task");
  assert.equal(Object.keys(cp3.state.records).length, cp3Count);
  assert.equal(cp3.events.length, 0);
  assert.ok(findAlerts(cp3, "cross_task_followup").length >= 1);

  // After full deletion, the tombstone rejects follow-ups as expired and never resurrects.
  const cp4 = createController({ cluster: createCluster(), clock: { now: 8_000_000 }, controllerId: "c4" });
  cp4.registerRun({ runId: "run-4d" });
  cp4.fence("run-4d", cp4.state.records["run-4d"].revision);
  cp4.applyArchiveCallback(
    "run-4d",
    { runId: "run-4d", generation: 1, sessions: ["s1", "s2"], transcriptRef: "archive://run-4d/g1" },
    {
      expectedRevision: cp4.state.records["run-4d"].revision,
      controllerEpoch: cp4.state.records["run-4d"].controllerEpoch,
      callbackId: "cb-4d",
    },
  );
  const deleted4d = await cp4.reap("run-4d", { controllerEpoch: cp4.state.records["run-4d"].controllerEpoch });
  assert.equal(deleted4d.ok, true);
  assert.equal(deleted4d.retained, false);
  const resurrect = cp4.admitFollowUp("run-4d", { taskKey: "task-1", followUpId: "f-resurrect" });
  assert.equal(resurrect.ok, false);
  assert.equal(resurrect.code, "run_expired");
  assert.equal(cp4.state.records["run-4d"].state, "deleted");
  assert.equal(cp4.events.length, 0);
  assert.equal(cp4.state.tombstones["run-4d"].transcriptRef, "archive://run-4d/g1");

  // Stale revision follow-up loses the CAS race and must not dispatch.
  const cp5 = createController({ cluster: createCluster(), clock: { now: 9_000_000 }, controllerId: "c5" });
  cp5.registerRun({ runId: "run-4e" });
  const rev5 = cp5.state.records["run-4e"].revision;
  // Another controller bumps the revision first.
  const other = cp5.cas("run-4e", rev5, (cur) => {
    cur.generation += 1;
    cur.lastUsedAt = cp5.clock.now;
    return cur;
  });
  assert.equal(other.ok, true);
  const loser = cp5.admitFollowUp("run-4e", { expectedRevision: rev5, taskKey: "task-1", followUpId: "f-loser" });
  assert.equal(loser.ok, false);
  assert.equal(loser.code, "revision_conflict");
  assert.equal(cp5.events.length, 0);
  assert.equal(cp5.state.records["run-4e"].lastUsedAt, cp5.clock.now);
});

test("5. monotonic state machine: fenced/deleting late writes, failed archive saves, controller epochs", async () => {
  // --- late write during fenced keeps state=fenced, blocks reap, and still rejects follow-ups ---
  {
    const clock = { now: 10_000_000 };
    const cluster = createCluster();
    const cp = createController({ cluster, clock });
    cp.registerRun({ runId: "run-5a" });
    cp.fence("run-5a", cp.state.records["run-5a"].revision);
    const epoch = cp.state.records["run-5a"].controllerEpoch;
    const archived = cp.applyArchiveCallback(
      "run-5a",
      { runId: "run-5a", generation: 1, sessions: ["s1", "s2"], transcriptRef: "archive://run-5a/g1" },
      { expectedRevision: cp.state.records["run-5a"].revision, controllerEpoch: epoch, callbackId: "cb-5a" },
    );
    assert.equal(archived.ok, true);

    const late = cp.lateWrite("run-5a", "late drain write after fence");
    assert.equal(late.ok, true);
    assert.equal(late.record.state, "fenced");
    assert.equal(late.record.generation, 2);
    assert.equal(late.record.archiveReceipt, null);
    assert.ok(findAlerts(cp, "late_write_after_fence").length >= 1);

    const blocked = await cp.reap("run-5a", { controllerEpoch: epoch });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.retained, true);
    assert.ok(blocked.reasons.includes("missing_receipt"));
    assert.equal(cluster.has("sandbox", "sbx-run-5a"), true);
    assert.equal(cluster.has("pvc", "pvc-run-5a"), true);
    assert.equal(cluster.deleted.length, 0);
    assert.equal(cp.state.tombstones["run-5a"], undefined);

    const followUp = cp.admitFollowUp("run-5a", { taskKey: "task-1", followUpId: "f-5a" });
    assert.equal(followUp.ok, false);
    assert.equal(followUp.code, "run_expired");
    assert.equal(cp.events.filter((e) => e.type === "followup_dispatch").length, 0);
    assert.equal(cp.state.records["run-5a"].state, "fenced");
  }

  // --- late write during deleting is rejected as an anomaly and cannot revert to active ---
  {
    const clock = { now: 11_000_000 };
    const cluster = createCluster();
    const cp = createController({ cluster, clock });
    cp.registerRun({ runId: "run-5b" });
    cp.fence("run-5b", cp.state.records["run-5b"].revision);
    const epoch = cp.state.records["run-5b"].controllerEpoch;
    const archived = cp.applyArchiveCallback(
      "run-5b",
      { runId: "run-5b", generation: 1, sessions: ["s1", "s2"], transcriptRef: "archive://run-5b/g1" },
      { expectedRevision: cp.state.records["run-5b"].revision, controllerEpoch: epoch, callbackId: "cb-5b" },
    );
    assert.equal(archived.ok, true);

    await assert.rejects(
      () => cp.reap("run-5b", { controllerEpoch: epoch, haltAfter: "sandbox" }),
      /simulated controller crash after sandbox/,
    );
    assert.equal(cp.state.records["run-5b"].state, "deleting");
    const revDuringDelete = cp.state.records["run-5b"].revision;
    const genDuringDelete = cp.state.records["run-5b"].generation;

    const anomaly = cp.lateWrite("run-5b", "write while half deleted");
    assert.equal(anomaly.ok, false);
    assert.equal(anomaly.code, "late_write_during_delete");
    assert.equal(cp.state.records["run-5b"].state, "deleting");
    assert.equal(cp.state.records["run-5b"].revision, revDuringDelete);
    assert.equal(cp.state.records["run-5b"].generation, genDuringDelete);
    assert.deepEqual(cp.state.records["run-5b"].deletedUids, ["uid-sbx-run-5b"]);
    assert.ok(findAlerts(cp, "late_write_during_delete").length >= 1);
    assert.ok(cp.events.some((e) => e.type === "late_write_anomaly"));

    const followUp = cp.admitFollowUp("run-5b", { taskKey: "task-1", followUpId: "f-5b" });
    assert.equal(followUp.ok, false);
    assert.equal(followUp.code, "run_expired");
    assert.equal(cp.events.filter((e) => e.type === "followup_dispatch").length, 0);
    assert.equal(cp.state.tombstones["run-5b"], undefined);

    // The half-deleted run remains cleanable by its owning controller.
    const resumed = cp.resumeCleanup("run-5b");
    assert.equal(resumed.ok, true);
    const finished = await cp.reap("run-5b", { controllerEpoch: cp.state.records["run-5b"].controllerEpoch });
    assert.equal(finished.ok, true);
    assert.equal(cp.state.records["run-5b"].state, "deleted");
  }

  // --- superseded controller fails CAS on archive callback and reap, losing to the new epoch ---
  {
    const clock = { now: 12_000_000 };
    const cluster = createCluster();
    const cpA = createController({ cluster, clock, controllerId: "controller-a" });
    cpA.registerRun({ runId: "run-5c" });
    cpA.fence("run-5c", cpA.state.records["run-5c"].revision);
    const epochA = cpA.state.records["run-5c"].controllerEpoch;
    const archived = cpA.applyArchiveCallback(
      "run-5c",
      { runId: "run-5c", generation: 1, sessions: ["s1", "s2"], transcriptRef: "archive://run-5c/g1" },
      { expectedRevision: cpA.state.records["run-5c"].revision, controllerEpoch: epochA, callbackId: "cb-5c" },
    );
    assert.equal(archived.ok, true);

    // A second controller shares the durable store and claims cleanup (bumps epoch + revision).
    const cpB = createController({ state: cpA.state, cluster, clock, controllerId: "controller-b" });
    const resumed = cpB.resumeCleanup("run-5c");
    assert.equal(resumed.ok, true);
    const epochB = cpB.state.records["run-5c"].controllerEpoch;
    const revB = cpB.state.records["run-5c"].revision;
    assert.ok(epochB > epochA);

    // Superseded controller cannot save a receipt even with the fresh revision.
    const staleSave = cpA.applyArchiveCallback(
      "run-5c",
      { runId: "run-5c", generation: 1, sessions: ["s1", "s2"], transcriptRef: "archive://run-5c/forged" },
      { expectedRevision: revB, controllerEpoch: epochA, callbackId: "cb-5c-stale" },
    );
    assert.equal(staleSave.ok, false);
    assert.equal(staleSave.code, "stale_controller");
    assert.ok(findAlerts(cpA, "archive_save_rejected").length >= 1);
    const afterStaleSave = cpB.state.records["run-5c"];
    assert.equal(afterStaleSave.revision, revB);
    assert.equal(afterStaleSave.controllerEpoch, epochB);
    assert.equal(afterStaleSave.state, "deleting");
    assert.equal(afterStaleSave.archiveReceipt.transcriptRef, "archive://run-5c/g1");

    // Superseded controller cannot continue cleanup with its stale epoch.
    const staleReap = await cpA.reap("run-5c", { controllerEpoch: epochA });
    assert.equal(staleReap.ok, false);
    assert.equal(staleReap.retained, true);
    assert.ok(staleReap.reasons.includes("stale_controller"));
    assert.equal(cluster.has("sandbox", "sbx-run-5c"), true);
    assert.equal(cluster.has("pvc", "pvc-run-5c"), true);
    assert.equal(cluster.deleted.length, 0);
    assert.equal(cpB.state.records["run-5c"].revision, revB);

    const finished = await cpB.reap("run-5c", { controllerEpoch: epochB });
    assert.equal(finished.ok, true);
    assert.equal(cpB.state.records["run-5c"].state, "deleted");
    assert.equal(cpB.state.tombstones["run-5c"].transcriptRef, "archive://run-5c/g1");
  }

  // --- a newer controller claiming the fence mid-reap aborts the stale reaper without overwrite ---
  {
    const clock = { now: 12_500_000 };
    const cluster = createCluster();
    const cpC = createController({ cluster, clock, controllerId: "controller-c1" });
    cpC.registerRun({ runId: "run-5e" });
    cpC.fence("run-5e", cpC.state.records["run-5e"].revision);
    const epochC = cpC.state.records["run-5e"].controllerEpoch;
    const archived = cpC.applyArchiveCallback(
      "run-5e",
      { runId: "run-5e", generation: 1, sessions: ["s1", "s2"], transcriptRef: "archive://run-5e/g1" },
      { expectedRevision: cpC.state.records["run-5e"].revision, controllerEpoch: epochC, callbackId: "cb-5e" },
    );
    assert.equal(archived.ok, true);

    let rival = null;
    const rawDelete = cluster.delete.bind(cluster);
    cluster.delete = (kind, name, uid) => {
      const res = rawDelete(kind, name, uid);
      if (!rival && kind === "sandbox" && res.status === "deleted") {
        rival = createController({ state: cpC.state, cluster, clock, controllerId: "controller-c2" });
        const claim = rival.resumeCleanup("run-5e");
        assert.equal(claim.ok, true);
      }
      return res;
    };

    const aborted = await cpC.reap("run-5e", { controllerEpoch: epochC });
    assert.equal(aborted.ok, false);
    assert.equal(aborted.retained, true);
    assert.ok(["stale_controller", "revision_conflict"].includes(aborted.code), `aborted.code=${aborted.code}`);
    // Stale reaper recorded nothing and deleted no further resources.
    assert.equal(rival.state.records["run-5e"].state, "deleting");
    assert.deepEqual(rival.state.records["run-5e"].deletedUids, []);
    assert.equal(cluster.has("pvc", "pvc-run-5e"), true);
    assert.equal(cluster.deleted.length, 1);

    const epochC2 = rival.state.records["run-5e"].controllerEpoch;
    const done = await rival.reap("run-5e", { controllerEpoch: epochC2 });
    assert.equal(done.ok, true);
    assert.equal(done.retained, false);
    assert.equal(rival.state.records["run-5e"].state, "deleted");
    assert.equal(cluster.has("pvc", "pvc-run-5e"), false);
    assert.equal(rival.state.tombstones["run-5e"].transcriptRef, "archive://run-5e/g1");
  }

  // --- failed archive saves keep the run fenced, retain disk, and alert (never reopen) ---
  {
    const clock = { now: 13_000_000 };
    const cluster = createCluster();
    const cp = createController({ cluster, clock });
    cp.registerRun({ runId: "run-5d" });
    cp.fence("run-5d", cp.state.records["run-5d"].revision);
    const epoch = cp.state.records["run-5d"].controllerEpoch;
    const rev = cp.state.records["run-5d"].revision;
    const receipt = { runId: "run-5d", generation: 1, sessions: ["s1", "s2"], transcriptRef: "archive://run-5d/g1" };

    const missingEpoch = cp.applyArchiveCallback("run-5d", receipt, { expectedRevision: rev, callbackId: "cb-5d-0" });
    assert.equal(missingEpoch.ok, false);
    assert.equal(missingEpoch.code, "missing_controller_epoch");

    const staleGen = cp.applyArchiveCallback(
      "run-5d",
      { ...receipt, generation: 0, transcriptRef: "archive://run-5d/g0" },
      { expectedRevision: rev, controllerEpoch: epoch, callbackId: "cb-5d-1" },
    );
    assert.equal(staleGen.ok, false);
    assert.equal(staleGen.code, "stale_generation");

    const staleEpoch = cp.applyArchiveCallback("run-5d", receipt, { expectedRevision: rev, controllerEpoch: epoch + 5, callbackId: "cb-5d-2" });
    assert.equal(staleEpoch.ok, false);
    assert.equal(staleEpoch.code, "stale_controller");

    const wrongRev = cp.applyArchiveCallback("run-5d", receipt, { expectedRevision: rev - 1, controllerEpoch: epoch, callbackId: "cb-5d-3" });
    assert.equal(wrongRev.ok, false);
    assert.equal(wrongRev.code, "revision_conflict");

    // Failed saves never reopen the run, never bump revision, and release no storage.
    assert.equal(cp.state.records["run-5d"].state, "fenced");
    assert.equal(cp.state.records["run-5d"].archiveReceipt, null);
    assert.equal(cp.state.records["run-5d"].revision, rev);
    assert.ok(findAlerts(cp, "archive_save_rejected").length >= 3);
    assert.ok(findAlerts(cp, "stale_receipt_rejected").length >= 1);

    const blocked = await cp.reap("run-5d", { controllerEpoch: epoch });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.retained, true);
    assert.ok(blocked.reasons.includes("missing_receipt"));
    assert.equal(cluster.has("sandbox", "sbx-run-5d"), true);
    assert.equal(cluster.has("pvc", "pvc-run-5d"), true);
    assert.equal(cluster.deleted.length, 0);

    const followUp = cp.admitFollowUp("run-5d", { taskKey: "task-1", followUpId: "f-5d" });
    assert.equal(followUp.ok, false);
    assert.equal(followUp.code, "run_expired");
    assert.equal(cp.events.filter((e) => e.type === "followup_dispatch").length, 0);
    assert.equal(cp.state.records["run-5d"].state, "fenced");

    // Only an epoch-matched, CAS-matched save unblocks cleanup.
    const good = cp.applyArchiveCallback("run-5d", receipt, { expectedRevision: rev, controllerEpoch: epoch, callbackId: "cb-5d-4" });
    assert.equal(good.ok, true);
    const done = await cp.reap("run-5d", { controllerEpoch: epoch });
    assert.equal(done.ok, true);
    assert.equal(cp.state.records["run-5d"].state, "deleted");
  }
});
