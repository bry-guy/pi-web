import test from "node:test";
import assert from "node:assert/strict";
import {
  PASSIVE,
  createLifecycle,
  isPrimeRoleRun,
  isMonotonicRoleStateTransition,
  roleRunExpiryEligibility,
  roleRunDeletionEligibility,
  casRoleRunTransition,
  fenceRoleRun,
  beginRoleRunDeletion,
  completeRoleRunDeletion,
  resumeRoleRunCleanup,
  sweepRoleRunExpiry,
  ROLE_RUN_IDLE_MS,
  ROLE_EXECUTION_CUTOFF_MS,
  ROLE_RUN_STATES,
  ROLE_RUN_STATE_ORDER,
} from "../workspaced/lifecycle.js";

const NOW = 10_000_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

// Fenced, idle, non-prime run with a valid receipt for its current generation.
function fencedRun(overrides = {}) {
  return {
    runId: "run-1",
    kind: "role",
    binding: { caller: "pi-web", taskKey: "task-1", primeStorage: false },
    revision: 1,
    controllerEpoch: 1,
    generation: 1,
    sessions: ["s1", "s2"],
    activity: "known",
    clockUncertain: false,
    activeTurn: false,
    state: "fenced",
    lastUsedAt: NOW - ROLE_RUN_IDLE_MS,
    archiveReceipt: {
      runId: "run-1",
      generation: 1,
      sessions: ["s2", "s1"],
      transcriptRef: "archive://run-1/g1",
    },
    ...overrides,
  };
}

function activeRun(overrides = {}) {
  return fencedRun({
    state: "active",
    controllerEpoch: 0,
    archiveReceipt: null,
    lastUsedAt: NOW - ROLE_RUN_IDLE_MS,
    ...overrides,
  });
}

function deletingRun(overrides = {}) {
  return fencedRun({
    state: "deleting",
    revision: 2,
    controllerEpoch: 1,
    cleanupStartedAt: NOW - MINUTE,
    cleanupOwner: "controller-a",
    ...overrides,
  });
}

test("existing lifecycle exports and pure expiry exports are available", () => {
  assert.equal(typeof createLifecycle, "function");
  assert.equal(PASSIVE.test("/api/state"), true);
  assert.equal(PASSIVE.test("/api/chat"), false);
  for (const fn of [
    isPrimeRoleRun,
    isMonotonicRoleStateTransition,
    roleRunExpiryEligibility,
    roleRunDeletionEligibility,
    casRoleRunTransition,
    fenceRoleRun,
    beginRoleRunDeletion,
    completeRoleRunDeletion,
    resumeRoleRunCleanup,
    sweepRoleRunExpiry,
  ]) {
    assert.equal(typeof fn, "function");
  }
  assert.deepEqual([...ROLE_RUN_STATES], ["active", "fenced", "deleting", "deleted"]);
  assert.equal(ROLE_RUN_STATE_ORDER.active, 0);
  assert.equal(ROLE_RUN_STATE_ORDER.deleted, 3);
  const lifecycle = createLifecycle({
    provider: { list: async () => [], upstream: () => null },
    maxAwake: 0,
    sweepMs: 0,
    log: () => {},
  });
  assert.equal(typeof lifecycle.sweep, "function");
  lifecycle.stop();
});

test("constants: 30-minute idle TTL and separate two-hour execution cutoff", () => {
  assert.equal(ROLE_RUN_IDLE_MS, 30 * MINUTE);
  assert.equal(ROLE_EXECUTION_CUTOFF_MS, 2 * HOUR);
  assert.notEqual(ROLE_RUN_IDLE_MS, ROLE_EXECUTION_CUTOFF_MS);
  // The two-hour cutoff is four times the idle TTL and is not the expiry threshold.
  assert.equal(ROLE_EXECUTION_CUTOFF_MS / ROLE_RUN_IDLE_MS, 4);
});

test("active run is fenced only after the 30-minute idle TTL (fake clock)", () => {
  const fresh = activeRun({ lastUsedAt: NOW - (ROLE_RUN_IDLE_MS - 1) });
  const justBefore = roleRunExpiryEligibility(fresh, { now: NOW });
  assert.equal(justBefore.eligible, false);
  assert.equal(justBefore.action, "none");
  assert.equal(justBefore.retain, true);
  assert.ok(justBefore.reasons.includes("not_idle"));
  assert.equal(justBefore.idleMs, ROLE_RUN_IDLE_MS - 1);

  const boundary = activeRun({ lastUsedAt: NOW });
  const exactlyAt = roleRunExpiryEligibility(boundary, { now: NOW + ROLE_RUN_IDLE_MS });
  assert.equal(exactlyAt.eligible, true);
  assert.equal(exactlyAt.action, "fence");
  assert.deepEqual(exactlyAt.reasons, []);
  assert.equal(exactlyAt.retain, true);
  assert.equal(exactlyAt.idleMs, ROLE_RUN_IDLE_MS);

  // One millisecond short of the boundary is still retained.
  const short = roleRunExpiryEligibility(boundary, { now: NOW + ROLE_RUN_IDLE_MS - 1 });
  assert.equal(short.eligible, false);
  assert.ok(short.reasons.includes("not_idle"));

  // Fake clock advancing past the TTL makes the same run eligible to fence.
  const old = activeRun({ lastUsedAt: NOW });
  assert.equal(roleRunExpiryEligibility(old, { now: NOW + 10 * MINUTE }).eligible, false);
  assert.equal(roleRunExpiryEligibility(old, { now: NOW + 31 * MINUTE }).eligible, true);
});

test("busy or active turn blocks expiry and deletion even past the TTL and two-hour cutoff", () => {
  for (const flag of ["activeTurn", "busy", "inflight", "turnActive"]) {
    const record = activeRun({ lastUsedAt: NOW - 3 * HOUR, [flag]: true });
    const expiry = roleRunExpiryEligibility(record, { now: NOW });
    assert.equal(expiry.eligible, false, flag);
    assert.equal(expiry.action, "none", flag);
    assert.ok(expiry.reasons.includes("active_turn"), flag);

    const fencedBusy = fencedRun({ [flag]: true });
    const deletion = roleRunDeletionEligibility(fencedBusy, { now: NOW });
    assert.equal(deletion.eligible, false, flag);
    assert.equal(deletion.retain, true, flag);
    assert.ok(deletion.reasons.includes("active_turn"), flag);

    const fenced = fenceRoleRun(record, { now: NOW, expectedRevision: 1, controllerId: "c1" });
    assert.equal(fenced.ok, false, flag);
    assert.equal(fenced.code, "not_eligible", flag);
    assert.equal(fenced.retained, true, flag);
    assert.equal(record.state, "active", flag);
  }
});

test("unknown, disconnected, or missing activity retains storage", () => {
  const variants = [
    { activity: undefined },
    { activity: null },
    { activity: "unknown" },
    { activity: "disconnected" },
    { activity: "known", disconnected: true },
    { activity: "known", connected: false },
  ];
  for (const variant of variants) {
    const active = activeRun({ lastUsedAt: NOW - 3 * HOUR, ...variant });
    const expiry = roleRunExpiryEligibility(active, { now: NOW });
    assert.equal(expiry.eligible, false, JSON.stringify(variant));
    assert.ok(expiry.reasons.includes("unknown_activity"), JSON.stringify(variant));

    const fenced = fencedRun(variant);
    const deletion = roleRunDeletionEligibility(fenced, { now: NOW });
    assert.equal(deletion.eligible, false, JSON.stringify(variant));
    assert.equal(deletion.retain, true, JSON.stringify(variant));
    assert.ok(deletion.reasons.includes("unknown_activity"), JSON.stringify(variant));
  }
});

test("uncertain or missing clock and timestamps retain storage", () => {
  const clockCases = [
    { now: undefined, expected: "uncertain_clock" },
    { now: null, expected: "uncertain_clock" },
    { now: Number.NaN, expected: "uncertain_clock" },
    { now: Number.POSITIVE_INFINITY, expected: "uncertain_clock" },
    { now: "10000000", expected: "uncertain_clock" },
  ];
  for (const c of clockCases) {
    const expiry = roleRunExpiryEligibility(activeRun({ lastUsedAt: NOW - HOUR }), { now: c.now });
    assert.equal(expiry.eligible, false, String(c.now));
    assert.ok(expiry.reasons.includes(c.expected), String(c.now));
    const deletion = roleRunDeletionEligibility(fencedRun(), { now: c.now });
    assert.equal(deletion.eligible, false, String(c.now));
    assert.equal(deletion.retain, true, String(c.now));
    assert.ok(deletion.reasons.includes(c.expected), String(c.now));
  }

  // Record-declared uncertain clock blocks regardless of the clock value.
  const flagged = roleRunExpiryEligibility(activeRun({ clockUncertain: true, lastUsedAt: NOW - HOUR }), { now: NOW });
  assert.equal(flagged.eligible, false);
  assert.ok(flagged.reasons.includes("uncertain_clock"));

  const timestampVariants = [
    { lastUsedAt: undefined, expected: "missing_timestamp" },
    { lastUsedAt: null, expected: "missing_timestamp" },
    { lastUsedAt: Number.NaN, expected: "missing_timestamp" },
    { lastUsedAt: "0", expected: "missing_timestamp" },
    { lastUsedAt: NOW + 1, expected: "clock_skew" },
  ];
  for (const v of timestampVariants) {
    const expiry = roleRunExpiryEligibility(activeRun({ lastUsedAt: v.lastUsedAt }), { now: NOW });
    assert.equal(expiry.eligible, false, String(v.lastUsedAt));
    if (v.expected === "clock_skew") assert.ok(expiry.idleMs < 0, String(v.lastUsedAt));
    else assert.equal(expiry.idleMs, null, String(v.lastUsedAt));
    assert.ok(expiry.reasons.includes(v.expected), String(v.lastUsedAt));

    const deletion = roleRunDeletionEligibility(fencedRun({ lastUsedAt: v.lastUsedAt }), { now: NOW });
    assert.equal(deletion.eligible, false, String(v.lastUsedAt));
    assert.ok(deletion.reasons.includes(v.expected), String(v.lastUsedAt));
  }
});

test("primes are never expired, fenced, or eligible for deletion", () => {
  const primeVariants = [
    { kind: "prime" },
    { prime: true },
    { primeStorage: true },
    { persistentPrime: true },
    { workspaceKind: "prime" },
    { binding: { caller: "pi-web", taskKey: "task-1", primeStorage: true } },
    { binding: { caller: "pi-web", taskKey: "task-1", kind: "prime" } },
    { resources: [{ kind: "pvc", name: "pvc-prime", uid: "uid-1", prime: true }] },
  ];
  for (const variant of primeVariants) {
    const active = activeRun({ lastUsedAt: NOW - 5 * HOUR, ...variant });
    assert.equal(isPrimeRoleRun(active), true, JSON.stringify(variant));
    const expiry = roleRunExpiryEligibility(active, { now: NOW });
    assert.equal(expiry.eligible, false, JSON.stringify(variant));
    assert.equal(expiry.action, "none", JSON.stringify(variant));
    assert.ok(expiry.reasons.includes("prime_protected"), JSON.stringify(variant));

    const fenced = fenceRoleRun(active, { now: NOW, expectedRevision: 1, controllerId: "c1" });
    assert.equal(fenced.ok, false, JSON.stringify(variant));
    assert.equal(fenced.code, "not_eligible", JSON.stringify(variant));
    assert.equal(active.state, "active", JSON.stringify(variant));

    const primeFenced = fencedRun({ ...variant });
    const deletion = roleRunDeletionEligibility(primeFenced, { now: NOW });
    assert.equal(deletion.eligible, false, JSON.stringify(variant));
    assert.equal(deletion.retain, true, JSON.stringify(variant));
    assert.ok(deletion.reasons.includes("prime_protected"), JSON.stringify(variant));
    assert.deepEqual(deletion.targets, [], JSON.stringify(variant));

    const begin = beginRoleRunDeletion(primeFenced, {
      now: NOW,
      expectedRevision: primeFenced.revision,
      expectedControllerEpoch: primeFenced.controllerEpoch,
      controllerId: "c1",
    });
    assert.equal(begin.ok, false, JSON.stringify(variant));
    assert.equal(begin.code, "not_eligible", JSON.stringify(variant));
  }
  assert.equal(isPrimeRoleRun(activeRun()), false);
});

test("deletion requires a readable archive receipt matching run, generation and sessions", () => {
  const cases = [
    {
      name: "missing receipt",
      record: fencedRun({ archiveReceipt: null }),
      reason: "missing_receipt",
    },
    {
      name: "missing transcript reference",
      record: fencedRun({
        archiveReceipt: { runId: "run-1", generation: 1, sessions: ["s1", "s2"], transcriptRef: "" },
      }),
      reason: "missing_transcript",
    },
    {
      name: "receipt for another run",
      record: fencedRun({
        archiveReceipt: { runId: "run-other", generation: 1, sessions: ["s1", "s2"], transcriptRef: "archive://other" },
      }),
      reason: "receipt_run_mismatch",
    },
    {
      name: "stale generation",
      record: fencedRun({
        archiveReceipt: { runId: "run-1", generation: 0, sessions: ["s1", "s2"], transcriptRef: "archive://run-1/g0" },
      }),
      reason: "generation_mismatch",
    },
    {
      name: "generation bumped after receipt",
      record: fencedRun({ generation: 2 }),
      reason: "generation_mismatch",
    },
    {
      name: "fewer sessions",
      record: fencedRun({
        archiveReceipt: { runId: "run-1", generation: 1, sessions: ["s1"], transcriptRef: "archive://run-1/g1" },
      }),
      reason: "incomplete_sessions",
    },
    {
      name: "extra sessions",
      record: fencedRun({
        archiveReceipt: { runId: "run-1", generation: 1, sessions: ["s1", "s2", "s3"], transcriptRef: "archive://run-1/g1" },
      }),
      reason: "incomplete_sessions",
    },
    {
      name: "duplicate sessions",
      record: fencedRun({
        archiveReceipt: { runId: "run-1", generation: 1, sessions: ["s1", "s1", "s2"], transcriptRef: "archive://run-1/g1" },
      }),
      reason: "incomplete_sessions",
    },
    {
      name: "record marked unreadable",
      record: fencedRun({ archiveReadable: false }),
      reason: "unreadable_receipt",
    },
    {
      name: "record has archive error",
      record: fencedRun({ archiveError: "object store unreachable" }),
      reason: "unreadable_receipt",
    },
  ];
  for (const c of cases) {
    const result = roleRunDeletionEligibility(c.record, { now: NOW });
    assert.equal(result.eligible, false, c.name);
    assert.equal(result.action, "none", c.name);
    assert.equal(result.retain, true, c.name);
    assert.ok(result.reasons.includes(c.reason), `${c.name}: reasons=${result.reasons}`);
    assert.deepEqual(result.targets, [], c.name);
  }

  // Controller-pull verification variants: throwing, explicit failure, and mismatches.
  const base = fencedRun();
  const verifyCases = [
    { name: "throw", verify: () => { throw new Error("archive pull failed"); }, reason: "unreadable_receipt" },
    { name: "returns false", verify: () => false, reason: "unreadable_receipt" },
    { name: "ok false", verify: () => ({ ok: false }), reason: "unreadable_receipt" },
    { name: "readable false", verify: () => ({ readable: false }), reason: "unreadable_receipt" },
    {
      name: "verified runId mismatch",
      verify: () => ({ ok: true, runId: "run-other", generation: 1, sessions: ["s1", "s2"], transcriptRef: "archive://run-1/g1" }),
      reason: "receipt_run_mismatch",
    },
    {
      name: "verified generation mismatch",
      verify: () => ({ ok: true, runId: "run-1", generation: 9, sessions: ["s1", "s2"], transcriptRef: "archive://run-1/g1" }),
      reason: "generation_mismatch",
    },
    {
      name: "verified sessions mismatch",
      verify: () => ({ ok: true, runId: "run-1", generation: 1, sessions: ["s1"], transcriptRef: "archive://run-1/g1" }),
      reason: "incomplete_sessions",
    },
    {
      name: "verified transcript mismatch",
      verify: () => ({ ok: true, runId: "run-1", generation: 1, sessions: ["s1", "s2"], transcriptRef: "archive://run-1/other" }),
      reason: "receipt_mismatch",
    },
  ];
  for (const c of verifyCases) {
    const result = roleRunDeletionEligibility(base, { now: NOW, verifyArchive: c.verify });
    assert.equal(result.eligible, false, c.name);
    assert.equal(result.retain, true, c.name);
    assert.ok(result.reasons.includes(c.reason), `${c.name}: reasons=${result.reasons}`);
  }

  // Passing verification object instead of callback.
  const failedPull = roleRunDeletionEligibility(base, { now: NOW, archiveVerification: { ok: false } });
  assert.equal(failedPull.eligible, false);
  assert.ok(failedPull.reasons.includes("unreadable_receipt"));

  const goodPull = roleRunDeletionEligibility(base, {
    now: NOW,
    archiveVerification: {
      ok: true,
      runId: "run-1",
      generation: 1,
      sessions: ["s2", "s1"],
      transcriptRef: "archive://run-1/g1",
    },
  });
  assert.equal(goodPull.eligible, true);
  assert.deepEqual(goodPull.reasons, []);
});

test("a valid fenced run reports deletion eligibility without mutating or deleting", () => {
  const resources = [
    { kind: "sandbox", name: "sbx-r-unique", uid: "uid-sbx", actualUid: "uid-sbx" },
    { kind: "pvc", name: "pvc-r-unique", uid: "uid-pvc" },
  ];
  const record = fencedRun({ resources });
  const snapshot = structuredClone(record);
  const result = roleRunDeletionEligibility(record, { now: NOW });
  assert.equal(result.eligible, true);
  assert.equal(result.action, "delete_storage");
  assert.deepEqual(result.reasons, []);
  assert.equal(result.retain, false);
  assert.equal(result.state, "fenced");
  assert.equal(result.generation, 1);
  assert.equal(result.controllerEpoch, 1);
  assert.deepEqual(result.targets, [
    { kind: "sandbox", name: "sbx-r-unique", uid: "uid-sbx" },
    { kind: "pvc", name: "pvc-r-unique", uid: "uid-pvc" },
  ]);
  assert.deepEqual(record, snapshot);
});

test("deletion resource checks retain storage on UID mismatch or prime resource", () => {
  const replaced = fencedRun({
    resources: [{ kind: "pvc", name: "pvc-r-unique", uid: "uid-old", actualUid: "uid-replacement" }],
  });
  const mismatch = roleRunDeletionEligibility(replaced, { now: NOW });
  assert.equal(mismatch.eligible, false);
  assert.ok(mismatch.reasons.includes("uid_mismatch"));
  assert.deepEqual(mismatch.targets, []);

  const noUid = fencedRun({ resources: [{ kind: "pvc", name: "pvc-r-unique" }] });
  const missing = roleRunDeletionEligibility(noUid, { now: NOW });
  assert.equal(missing.eligible, false);
  assert.ok(missing.reasons.includes("missing_uid"));

  const primeResource = fencedRun({
    resources: [{ kind: "pvc", name: "pvc-prime", uid: "uid-prime", prime: true }],
  });
  const prime = roleRunDeletionEligibility(primeResource, { now: NOW });
  assert.equal(prime.eligible, false);
  assert.ok(prime.reasons.includes("prime_protected"));
});

test("follow-up race while active retains storage", () => {
  for (const flag of ["followUpPending", "followUpInFlight", "pendingFollowUp", "followUpRace"]) {
    const active = activeRun({ lastUsedAt: NOW - HOUR, [flag]: true });
    const expiry = roleRunExpiryEligibility(active, { now: NOW });
    assert.equal(expiry.eligible, false, flag);
    assert.ok(expiry.reasons.includes("followup_race"), flag);

    const deletion = roleRunDeletionEligibility(fencedRun({ [flag]: true }), { now: NOW });
    assert.equal(deletion.eligible, false, flag);
    assert.equal(deletion.retain, true, flag);
    assert.ok(deletion.reasons.includes("followup_race"), flag);
  }

  // An accepted follow-up extends last use, pushing the idle TTL out.
  const active = activeRun({ lastUsedAt: NOW - ROLE_RUN_IDLE_MS + 1 });
  assert.equal(roleRunExpiryEligibility(active, { now: NOW }).eligible, false);
  assert.equal(roleRunExpiryEligibility(active, { now: NOW + ROLE_RUN_IDLE_MS }).eligible, true);
});

test("controller restart mid-cleanup retains storage until epoch resume via CAS", () => {
  const restarted = deletingRun({ controllerRestarted: true });
  const blocked = roleRunDeletionEligibility(restarted, { now: NOW, controllerId: "controller-b" });
  assert.equal(blocked.eligible, false);
  assert.equal(blocked.retain, true);
  assert.ok(blocked.reasons.includes("controller_restart"));

  // Another controller's partial cleanup (owner mismatch) also retains.
  const ownedByOther = deletingRun({ cleanupOwner: "controller-a" });
  const mismatch = roleRunDeletionEligibility(ownedByOther, { now: NOW, controllerId: "controller-b" });
  assert.equal(mismatch.eligible, false);
  assert.ok(mismatch.reasons.includes("controller_restart"));

  // Resume bumps controllerEpoch and clears the restart flag through CAS.
  const resumed = resumeRoleRunCleanup(restarted, {
    expectedRevision: restarted.revision,
    expectedControllerEpoch: restarted.controllerEpoch,
    controllerId: "controller-b",
  });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.code, "resumed");
  assert.equal(resumed.record.state, "deleting");
  assert.equal(resumed.record.controllerEpoch, 2);
  assert.equal(resumed.record.revision, restarted.revision + 1);
  assert.equal(resumed.record.cleanupOwner, "controller-b");
  assert.equal(resumed.record.controllerRestarted, false);
  assert.equal(restarted.controllerEpoch, 1, "input record is not mutated");

  // Superseded controller epoch is rejected.
  const stale = casRoleRunTransition(resumed.record, {
    expectedRevision: resumed.record.revision,
    expectedControllerEpoch: 1,
    to: "deleted",
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, "stale_controller");
  assert.equal(stale.controllerEpoch, 2);

  // New epoch may proceed to deletion eligibility and completion.
  const eligible = roleRunDeletionEligibility(resumed.record, { now: NOW, controllerId: "controller-b" });
  assert.equal(eligible.eligible, true);
  const completed = completeRoleRunDeletion(resumed.record, {
    now: NOW,
    expectedRevision: resumed.record.revision,
    expectedControllerEpoch: 2,
    controllerId: "controller-b",
  });
  assert.equal(completed.ok, true);
  assert.equal(completed.code, "deleted");
  assert.equal(completed.record.state, "deleted");
  assert.equal(completed.record.tombstone, true);
  assert.equal(completed.record.transcriptRef, "archive://run-1/g1");
  assert.equal(completed.record.revision, resumed.record.revision + 1);

  // Resuming a fenced run without a receipt bumps controllerEpoch but keeps state fenced
  // so beginRoleRunDeletion still enforces verified archive receipt checks.
  const fencedNoReceipt = fencedRun({ archiveReceipt: null, controllerRestarted: true });
  const resumedFenced = resumeRoleRunCleanup(fencedNoReceipt, {
    expectedRevision: fencedNoReceipt.revision,
    expectedControllerEpoch: fencedNoReceipt.controllerEpoch,
    controllerId: "controller-b",
  });
  assert.equal(resumedFenced.ok, true);
  assert.equal(resumedFenced.record.state, "fenced");
  assert.equal(resumedFenced.record.controllerEpoch, fencedNoReceipt.controllerEpoch + 1);
  assert.equal(roleRunDeletionEligibility(resumedFenced.record, { now: NOW, controllerId: "controller-b" }).eligible, false);

  // Resume refuses active and deleted records.
  const notFenced = resumeRoleRunCleanup(activeRun(), {
    expectedRevision: 1,
    expectedControllerEpoch: 0,
    controllerId: "controller-b",
  });
  assert.equal(notFenced.ok, false);
  assert.equal(notFenced.code, "not_fenced");
  const alreadyDeleted = resumeRoleRunCleanup(completed.record, {
    expectedRevision: completed.record.revision,
    expectedControllerEpoch: 2,
    controllerId: "controller-b",
  });
  assert.equal(alreadyDeleted.ok, false);
  assert.equal(alreadyDeleted.code, "already_deleted");
});

test("two-hour execution cutoff is not deletion permission", () => {
  // An active run older than two hours is eligible only to fence, never to delete.
  const old = activeRun({ lastUsedAt: NOW - ROLE_EXECUTION_CUTOFF_MS - MINUTE });
  const expiry = roleRunExpiryEligibility(old, { now: NOW });
  assert.equal(expiry.eligible, true);
  assert.equal(expiry.action, "fence");
  const deletion = roleRunDeletionEligibility(old, { now: NOW });
  assert.equal(deletion.eligible, false);
  assert.equal(deletion.action, "none");
  assert.equal(deletion.retain, true);
  assert.ok(deletion.reasons.includes("not_fenced"));

  // Age past the cutoff cannot substitute for a missing archive receipt.
  const fencedOldMissingReceipt = fencedRun({
    lastUsedAt: NOW - 2 * ROLE_EXECUTION_CUTOFF_MS,
    archiveReceipt: null,
  });
  const noReceipt = roleRunDeletionEligibility(fencedOldMissingReceipt, { now: NOW });
  assert.equal(noReceipt.eligible, false);
  assert.ok(noReceipt.reasons.includes("missing_receipt"));

  // Nor can it fence a busy run.
  const busyOld = activeRun({ lastUsedAt: NOW - ROLE_EXECUTION_CUTOFF_MS, activeTurn: true });
  assert.equal(roleRunExpiryEligibility(busyOld, { now: NOW }).eligible, false);

  // A fenced run with a verified receipt is eligible regardless of age; deletion is
  // gated by fence + archive verification, not by the two-hour cutoff.
  const validOld = fencedRun({ lastUsedAt: NOW - 3 * HOUR });
  const eligible = roleRunDeletionEligibility(validOld, { now: NOW });
  assert.equal(eligible.eligible, true);
});

test("monotonic state order allows forward transitions only", () => {
  assert.equal(isMonotonicRoleStateTransition("active", "active"), true);
  assert.equal(isMonotonicRoleStateTransition("active", "fenced"), true);
  assert.equal(isMonotonicRoleStateTransition("fenced", "deleting"), true);
  assert.equal(isMonotonicRoleStateTransition("deleting", "deleted"), true);
  assert.equal(isMonotonicRoleStateTransition("deleted", "deleted"), true);
  assert.equal(isMonotonicRoleStateTransition("fenced", "fenced"), true);

  assert.equal(isMonotonicRoleStateTransition("fenced", "active"), false);
  assert.equal(isMonotonicRoleStateTransition("deleting", "fenced"), false);
  assert.equal(isMonotonicRoleStateTransition("deleting", "active"), false);
  assert.equal(isMonotonicRoleStateTransition("deleted", "deleting"), false);
  assert.equal(isMonotonicRoleStateTransition("deleted", "active"), false);
  assert.equal(isMonotonicRoleStateTransition("active", "unknown"), false);
  assert.equal(isMonotonicRoleStateTransition(undefined, "fenced"), false);
  assert.equal(isMonotonicRoleStateTransition("active", undefined), false);
});

test("monotonic eligibility never fences already fenced, deleting, or deleted states", () => {
  for (const state of ["fenced", "deleting", "deleted"]) {
    const record = fencedRun({ state, lastUsedAt: NOW - 5 * HOUR });
    const expiry = roleRunExpiryEligibility(record, { now: NOW });
    assert.equal(expiry.eligible, false, state);
    assert.equal(expiry.action, "none", state);
    assert.ok(expiry.reasons.includes("not_active"), state);
    assert.equal(fenceRoleRun(record, { now: NOW, expectedRevision: record.revision }).ok, false, state);
  }
  const deleted = fencedRun({ state: "deleted" });
  const deletion = roleRunDeletionEligibility(deleted, { now: NOW });
  assert.equal(deletion.eligible, false);
  assert.ok(deletion.reasons.includes("already_deleted"));
  assert.equal(deletion.retain, false);
});

test("CAS requires matching resourceVersion and controllerEpoch", () => {
  assert.equal(casRoleRunTransition(null, { expectedRevision: 1, to: "fenced" }).code, "missing_record");

  const active = activeRun();
  assert.equal(casRoleRunTransition(active, { to: "fenced" }).code, "missing_revision");
  assert.equal(casRoleRunTransition(active, { expectedRevision: 2, to: "fenced" }).code, "revision_conflict");
  assert.equal(casRoleRunTransition(active, { expectedRevision: 2, to: "fenced" }).revision, 1);

  const fenced = fencedRun();
  assert.equal(casRoleRunTransition(fenced, { expectedRevision: 1, to: "deleting" }).code, "missing_controller_epoch");
  const stale = casRoleRunTransition(fenced, {
    expectedRevision: 1,
    expectedControllerEpoch: 0,
    to: "deleting",
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, "stale_controller");
  assert.equal(stale.controllerEpoch, 1);
  assert.equal(stale.revision, 1);

  const moved = casRoleRunTransition(fenced, {
    expectedRevision: 1,
    expectedControllerEpoch: 1,
    to: "deleting",
    mutate: draft => {
      draft.cleanupStartedAt = NOW;
      draft.controllerEpoch = 2;
      return draft;
    },
  });
  assert.equal(moved.ok, true);
  assert.equal(moved.record.state, "deleting");
  assert.equal(moved.record.revision, 2);
  assert.equal(moved.record.controllerEpoch, 2);
  assert.equal(moved.record.cleanupStartedAt, NOW);
  assert.equal(fenced.state, "fenced");
  assert.equal(fenced.revision, 1);
  assert.equal(fenced.controllerEpoch, 1);

  // resourceVersion alias is accepted and incremented alongside revision.
  const versioned = { ...fenced, resourceVersion: 7 };
  delete versioned.revision;
  const versionedMove = casRoleRunTransition(versioned, {
    expectedResourceVersion: 7,
    expectedEpoch: 1,
    to: "deleting",
  });
  assert.equal(versionedMove.ok, true);
  assert.equal(versionedMove.record.revision, 8);
  assert.equal(versionedMove.record.resourceVersion, 8);

  // Backwards transitions and unknown targets are rejected.
  const reopen = casRoleRunTransition(fenced, {
    expectedRevision: 1,
    expectedControllerEpoch: 1,
    to: "active",
  });
  assert.equal(reopen.ok, false);
  assert.equal(reopen.code, "illegal_transition");
  assert.equal(reopen.from, "fenced");
  assert.equal(reopen.to, "active");

  const unknown = casRoleRunTransition(fenced, {
    expectedRevision: 1,
    expectedControllerEpoch: 1,
    to: "expired",
  });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, "unknown_state");

  const mutatedState = casRoleRunTransition(fenced, {
    expectedRevision: 1,
    expectedControllerEpoch: 1,
    to: "deleting",
    mutate: draft => {
      draft.state = "active";
      return draft;
    },
  });
  assert.equal(mutatedState.ok, false);
  assert.equal(mutatedState.code, "illegal_transition");
});

test("fence, begin, complete transitions are pure eligibility reports", () => {
  const active = activeRun({ lastUsedAt: NOW - ROLE_RUN_IDLE_MS - MINUTE });
  const snapshot = structuredClone(active);

  const fenced = fenceRoleRun(active, {
    now: NOW,
    expectedRevision: 1,
    controllerId: "controller-a",
  });
  assert.equal(fenced.ok, true);
  assert.equal(fenced.code, "fenced");
  assert.equal(fenced.retained, true);
  assert.equal(fenced.record.state, "fenced");
  assert.equal(fenced.record.controllerEpoch, 1);
  assert.equal(fenced.record.revision, 2);
  assert.equal(fenced.record.fencedBy, "controller-a");
  assert.deepEqual(active, snapshot, "fenceRoleRun must not mutate its input");

  // Wrong revision fails without moving state.
  const staleFence = fenceRoleRun(activeRun({ lastUsedAt: NOW - HOUR }), {
    now: NOW,
    expectedRevision: 9,
    controllerId: "controller-a",
  });
  assert.equal(staleFence.ok, false);
  assert.equal(staleFence.code, "revision_conflict");
  assert.equal(staleFence.retained, true);

  // Attach the receipt that the pre-fence archive pull saved for generation 1.
  const withReceipt = {
    ...fenced.record,
    archiveReceipt: {
      runId: "run-1",
      generation: 1,
      sessions: ["s1", "s2"],
      transcriptRef: "archive://run-1/g1",
    },
  };
  const begin = beginRoleRunDeletion(withReceipt, {
    now: NOW,
    expectedRevision: 2,
    expectedControllerEpoch: 1,
    controllerId: "controller-a",
  });
  assert.equal(begin.ok, true);
  assert.equal(begin.code, "deleting");
  assert.equal(begin.retained, true);
  assert.equal(begin.record.state, "deleting");
  assert.equal(begin.record.revision, 3);
  assert.equal(begin.record.cleanupOwner, "controller-a");

  const completed = completeRoleRunDeletion(begin.record, {
    now: NOW,
    expectedRevision: 3,
    expectedControllerEpoch: 1,
    controllerId: "controller-a",
  });
  assert.equal(completed.ok, true);
  assert.equal(completed.code, "deleted");
  assert.equal(completed.retained, false);
  assert.equal(completed.record.state, "deleted");
  assert.equal(completed.record.revision, 4);
  assert.equal(completed.record.tombstone, true);
  assert.equal(completed.record.transcriptRef, "archive://run-1/g1");
  assert.equal(completed.record.deletedAt, NOW);

  // Completing directly from fenced is refused; the state machine needs deleting.
  const skipDeleting = completeRoleRunDeletion(withReceipt, {
    now: NOW,
    expectedRevision: 2,
    expectedControllerEpoch: 1,
    controllerId: "controller-a",
  });
  assert.equal(skipDeleting.ok, false);
  assert.equal(skipDeleting.code, "not_deleting");
  assert.equal(skipDeleting.retained, true);

  // Begin refuses an active run.
  const beginActive = beginRoleRunDeletion(activeRun({ lastUsedAt: NOW - HOUR }), {
    now: NOW,
    expectedRevision: 1,
    expectedControllerEpoch: 0,
    controllerId: "controller-a",
  });
  assert.equal(beginActive.ok, false);
  assert.equal(beginActive.code, "not_eligible");
  assert.equal(beginActive.retained, true);
});

test("fenced late write bumps generation, clears receipt, stays fenced and blocks deletion", () => {
  const fenced = fencedRun({ revision: 3 });
  const late = casRoleRunTransition(fenced, {
    expectedRevision: 3,
    expectedControllerEpoch: 1,
    to: "fenced",
    mutate: draft => {
      draft.generation += 1;
      draft.archiveReceipt = null;
      return draft;
    },
  });
  assert.equal(late.ok, true);
  assert.equal(late.record.state, "fenced");
  assert.equal(late.record.generation, 2);
  assert.equal(late.record.archiveReceipt, null);
  assert.equal(late.record.revision, 4);
  assert.equal(late.record.controllerEpoch, 1);

  const blocked = roleRunDeletionEligibility(late.record, { now: NOW });
  assert.equal(blocked.eligible, false);
  assert.equal(blocked.retain, true);
  assert.ok(blocked.reasons.includes("missing_receipt"));

  // A receipt for generation 1 is stale against the bumped generation.
  const staleReplay = {
    ...late.record,
    archiveReceipt: { ...fenced.archiveReceipt },
  };
  const stale = roleRunDeletionEligibility(staleReplay, { now: NOW });
  assert.equal(stale.eligible, false);
  assert.ok(stale.reasons.includes("generation_mismatch"));

  // Only a fresh receipt for generation 2 unblocks deletion.
  const fresh = {
    ...late.record,
    archiveReceipt: {
      runId: "run-1",
      generation: 2,
      sessions: ["s1", "s2"],
      transcriptRef: "archive://run-1/g2",
    },
  };
  const ok = roleRunDeletionEligibility(fresh, { now: NOW });
  assert.equal(ok.eligible, true);
  assert.deepEqual(ok.reasons, []);

  // A fenced run can never be reopened to active through CAS.
  const reopen = casRoleRunTransition(fenced, {
    expectedRevision: 3,
    expectedControllerEpoch: 1,
    to: "active",
  });
  assert.equal(reopen.ok, false);
  assert.equal(reopen.code, "illegal_transition");
});

test("sweepRoleRunExpiry reports eligible and retained runs without mutating input", () => {
  const records = {
    "run-idle": activeRun({ runId: "run-idle", lastUsedAt: NOW - ROLE_RUN_IDLE_MS }),
    "run-fresh": activeRun({ runId: "run-fresh", lastUsedAt: NOW - 10 * MINUTE }),
    "run-busy": activeRun({ runId: "run-busy", lastUsedAt: NOW - HOUR, activeTurn: true }),
    "run-prime": activeRun({ runId: "run-prime", kind: "prime", lastUsedAt: NOW - 5 * HOUR }),
    "run-fenced": fencedRun({ runId: "run-fenced", lastUsedAt: NOW - 5 * HOUR }),
    "run-unknown": activeRun({ runId: "run-unknown", activity: "disconnected", lastUsedAt: NOW - HOUR }),
    "run-clock": activeRun({ runId: "run-clock", clockUncertain: true, lastUsedAt: NOW - HOUR }),
  };
  const snapshot = structuredClone(records);

  const sweep = sweepRoleRunExpiry(records, { now: NOW });
  assert.equal(sweep.at, NOW);
  assert.deepEqual(sweep.eligible.map(item => item.runId), ["run-idle"]);
  assert.equal(sweep.eligible[0].revision, 1);
  assert.equal(sweep.eligible[0].controllerEpoch, 0);

  const retained = new Map(sweep.retained.map(item => [item.runId, item.reasons]));
  assert.equal(retained.has("run-idle"), false);
  assert.ok(retained.get("run-fresh").includes("not_idle"));
  assert.ok(retained.get("run-busy").includes("active_turn"));
  assert.ok(retained.get("run-prime").includes("prime_protected"));
  assert.ok(retained.get("run-fenced").includes("not_active"));
  assert.ok(retained.get("run-unknown").includes("unknown_activity"));
  assert.ok(retained.get("run-clock").includes("uncertain_clock"));
  assert.deepEqual(records, snapshot, "sweep must not mutate records");

  // Advancing the fake clock makes the fresh run eligible too; the prime never is.
  const later = sweepRoleRunExpiry(records, { now: NOW + 25 * MINUTE });
  assert.deepEqual(later.eligible.map(item => item.runId).sort(), ["run-fresh", "run-idle"]);
  assert.equal(later.eligible.some(item => item.runId === "run-prime"), false);

  // Uncertain sweep clock fences nothing.
  const noClock = sweepRoleRunExpiry(records, { now: Number.NaN });
  assert.equal(noClock.at, null);
  assert.deepEqual(noClock.eligible, []);
  assert.equal(noClock.retained.length, Object.keys(records).length);
});

test("missing records retain storage instead of reporting eligibility", () => {
  for (const value of [null, undefined, 42, "run"]) {
    const expiry = roleRunExpiryEligibility(value, { now: NOW });
    assert.equal(expiry.eligible, false);
    assert.deepEqual(expiry.reasons, ["missing_record"]);
    assert.equal(expiry.retain, true);

    const deletion = roleRunDeletionEligibility(value, { now: NOW });
    assert.equal(deletion.eligible, false);
    assert.deepEqual(deletion.reasons, ["missing_record"]);
    assert.equal(deletion.retain, true);
  }

  const noState = fencedRun();
  delete noState.state;
  const missingState = roleRunExpiryEligibility(noState, { now: NOW });
  assert.equal(missingState.eligible, false);
  assert.ok(missingState.reasons.includes("missing_state"));
});

test("fencing bumps controllerEpoch and stale epoch cannot delete", () => {
  const active = activeRun({ lastUsedAt: NOW - HOUR });
  const fenced = fenceRoleRun(active, { now: NOW, expectedRevision: 1, controllerId: "controller-a" });
  assert.equal(fenced.ok, true);
  assert.equal(fenced.record.controllerEpoch, 1);

  // Fenced without a controller epoch never records deletion eligibility.
  const zeroEpoch = fencedRun({ controllerEpoch: 0 });
  const blocked = roleRunDeletionEligibility(zeroEpoch, { now: NOW });
  assert.equal(blocked.eligible, false);
  assert.ok(blocked.reasons.includes("stale_controller"));

  // A cleanup attempt under an epoch different from the record's is rejected.
  const withReceipt = {
    ...fenced.record,
    archiveReceipt: { ...fencedRun().archiveReceipt },
  };
  const wrongEpoch = casRoleRunTransition(withReceipt, {
    expectedRevision: withReceipt.revision,
    expectedControllerEpoch: 99,
    to: "deleting",
  });
  assert.equal(wrongEpoch.ok, false);
  assert.equal(wrongEpoch.code, "stale_controller");
  assert.equal(withReceipt.state, "fenced");
});
