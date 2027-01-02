// Sleep/wake for workers. A sleeping worker is scaled to zero (its volume
// stays), so idle projects cost no memory. At most maxAwake run at once; the
// least recently used idle one sleeps to make room. idleMs optionally also
// sleeps workers after a fixed idle time. Activity = proxied requests other
// than the passive ones web makes on its own (state, events, health).
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { isRoleRunName } from "./manifests.js";

export const PASSIVE = /^\/api\/(events|state|health)$/;

// provider.upstream(name) is a base URL, or { url, headers } when the worker sits behind a
// gateway that routes by header (OpenShell routes by Host), with an optional https agent (client
// certificate) and error ({ code, message }: the worker can't be reached, e.g. no certificate).
// Null when it has no address.
export function upstreamOf(provider, name) {
  const u = provider.upstream(name);
  if (!u) return null;
  return typeof u === "string" ? { url: u, headers: {} } : { url: u.url, headers: u.headers || {}, agent: u.agent, error: u.error };
}

// fetch() ignores a Host header and an agent, so a request that sets either goes through node:http(s).
export function upstreamFetch(url, init = {}) {
  const headers = new Headers(init.headers);
  if (!headers.has("host") && !init.agent) return globalThis.fetch(url, init);
  const u = new URL(url);
  const tls = u.protocol === "https:";
  // The certificate is the gateway's, not the Host header's (node would take SNI from it); no SNI for an IP.
  const servername = tls ? (isIP(u.hostname) ? "" : u.hostname) : undefined;
  return new Promise((resolve, reject) => {
    const req = (tls ? https : http).request(u, { method: init.method || "GET", headers: Object.fromEntries(headers), signal: init.signal, agent: init.agent, servername }, res => {
      try {
        const out = new Headers();
        for (const [k, v] of Object.entries(res.headers)) for (const x of [].concat(v)) out.append(k, x);
        const empty = init.method === "HEAD" || [204, 205, 304].includes(res.statusCode);
        resolve(new Response(empty ? null : Readable.toWeb(res), { status: res.statusCode, statusText: res.statusMessage, headers: out }));
      } catch (e) { // e.g. a status Response refuses (outside 200-599)
        res.destroy();
        reject(e);
      }
    });
    req.on("error", reject);
    const body = init.body;
    if (body == null) req.end();
    else if (typeof body === "string" || body instanceof Uint8Array) req.end(body);
    else Readable.fromWeb(body).on("error", e => req.destroy(e)).pipe(req);
  });
}

export function createLifecycle({
  provider, fetchImpl = upstreamFetch, log = console.log, isRole = null,
  roleRunStore = null, roleArchive = null, rolePurgeEnabled = false, controllerId = null,
  idleMs = 0, maxAwake = 3, sweepMs = 60_000, wakeTimeoutMs = 45_000, pollMs = 500, cacheMs = 3_000, now = Date.now,
}) {
  const lastUsed = new Map();
  const roleStarts = new Map();
  const roleLimitMs = ROLE_EXECUTION_CUTOFF_MS;
  const inflight = new Map();
  const waking = new Map();
  // Wakes run one at a time: each start (and its preload)
  // briefly needs more memory than an idle worker, so they must not stack.
  let wakeQueue = Promise.resolve();
  let cache = { at: -Infinity, byName: new Map() };
  let refreshing = null;

  async function refresh() {
    if (refreshing) return refreshing;
    refreshing = (async () => {
      const list = await provider.list();
      cache = { at: now(), byName: new Map(list.map(w => [w.name, w])) };
      for (const w of list) if (!lastUsed.has(w.name)) lastUsed.set(w.name, now());
      if (isRole) {
        for (const name of roleStarts.keys()) {
          const w = cache.byName.get(name);
          if (!w || w.state === "sleeping" || !isRole(w)) roleStarts.delete(name);
        }
        for (const w of list) {
          if (w.state !== "running" || !isRole(w)) continue;
          const start = Math.min(roleStarts.get(w.name) ?? now(), w.readySince ?? now());
          roleStarts.set(w.name, start);
        }
      }
      return list;
    })().finally(() => { refreshing = null; });
    return refreshing;
  }
  async function info(name) {
    if (now() - cache.at > cacheMs) await refresh();
    return cache.byName.get(name) || null;
  }
  const touch = name => lastUsed.set(name, now());
  const lastUsedAt = name => lastUsed.get(name) ?? null;
  // A request in flight, or the worker reporting an agent turn.
  const busy = async name => !!inflight.get(name) || !!(await health(name))?.busy;

  async function health(name) {
    const up = upstreamOf(provider, name);
    if (!up || up.error) return null;
    try {
      const res = await fetchImpl(`${up.url}/api/health`, { headers: up.headers, agent: up.agent, signal: AbortSignal.timeout(2_000) });
      return res.ok ? await res.json() : null;
    } catch { return null; }
  }

  // Can this worker be put to sleep right now without interrupting anything?
  async function evictable(w, requireHealth = false) {
    if (w.state !== "running" || w.pinned || inflight.get(w.name)) return false;
    const h = await health(w.name);
    if (requireHealth && !h) return false;
    if (h?.busy) { touch(w.name); return false; }
    return true;
  }

  // LRU: keep at most maxAwake workers up (pinned ones count but are never
  // chosen); put the least recently used idle ones to sleep to make room.
  async function makeRoom(keep, reserve = 0) {
    if (!maxAwake) return;
    const list = [...(await refresh())];
    // A failed worker (crash loop, unschedulable, sandbox won't boot) holds no
    // running process worth counting; leave it for the user to see and restart.
    const awake = list.filter(w => w.state !== "sleeping" && w.state !== "failed" && !w.problem?.fatal && w.name !== keep);
    let excess = awake.length + reserve - maxAwake;
    const candidates = awake.sort((a, b) => (lastUsed.get(a.name) ?? 0) - (lastUsed.get(b.name) ?? 0));
    for (const w of candidates) {
      if (excess <= 0) break;
      if (!await evictable(w, true)) continue;
      await sleep(w.name, "least recently used").then(() => excess--, e => log(`workspaced: could not sleep ${w.name}: ${e.message}`));
    }
    if (excess > 0) log(`workspaced: ${excess} over the ${maxAwake}-worker limit; every awake worker is busy or pinned`);
  }

  async function doWake(name) {
    const started = now();
    await makeRoom(name, 1);
    await provider.scale(name, 1);
    // The budget is for the worker to answer: it starts after scale, which for an OpenShell sandbox also waits (bounded,
    // at most 40 s: openshellProvider's feedWaitMs + settleWaitMs) for the model login, so that wait never reads as "starting".
    const deadline = now() + wakeTimeoutMs;
    while (now() < deadline) {
      const w = cache.byName.get(name);
      if (w?.problem?.fatal) { log(`workspaced: ${name} failed to start: ${w.problem.reason}`); return false; }
      if (await health(name)) {
        log(`workspaced: woke ${name} in ${now() - started}ms`);
        cache.at = -Infinity;
        touch(name);
        return true;
      }
      await new Promise(r => setTimeout(r, pollMs));
      await refresh().catch(() => {});
    }
    return false;
  }

  // Resolves true once the worker answers; false if it is still starting.
  async function ensureAwake(name) {
    const w = await info(name);
    if (w?.problem?.fatal) return false;
    if (w?.state !== "sleeping" && w?.state !== "starting") return true;
    if (!waking.has(name)) {
      const run = wakeQueue.then(() => doWake(name)).finally(() => waking.delete(name));
      wakeQueue = run.catch(() => {});
      waking.set(name, run);
    }
    return waking.get(name);
  }

  async function archiveRoleRun(name, { reason = "turn_end" } = {}) {
    if (!roleRunStore || !roleArchive || !isRoleRunName(name)) return { ok: false, reason: "archive_not_applicable" };
    const record = await roleRunStore.get(name);
    if (!record) return { ok: false, reason: "missing_record" };
    if (record.state === "deleted" || isPrimeRoleRun(record)) return { ok: false, reason: "not_archivable" };
    if (inflight.get(name)) return { ok: false, reason: "inflight_request" };
    const up = upstreamOf(provider, name);
    if (!up || up.error) return { ok: false, reason: "worker_unreachable" };
    const pulled = await roleArchive.pullArchive({
      runId: record.runId,
      workspaceName: record.workspaceName || name,
      generation: record.generation,
      knownSessions: record.sessions || [],
      upstream: up,
    });
    if (!pulled.ok) {
      log(`workspaced: archive pull for ${name} (${reason}) retained storage: ${pulled.reason}`);
      return pulled;
    }
    const checkRecord = { ...record, sessions: pulled.sessions };
    const verification = await roleArchive.verifyArchive(pulled.receipt, { record: checkRecord });
    if (!verification?.ok || !verification?.readable) {
      log(`workspaced: archive verify for ${name} (${reason}) failed (${verification?.reason || "unreadable"}); retaining storage`);
      return { ok: false, reason: verification?.reason || "unreadable_receipt" };
    }
    const latest = await roleRunStore.get(name);
    if (!latest || latest.state === "deleted") return { ok: false, reason: "missing_record" };
    if (latest.generation !== record.generation) {
      return { ok: false, reason: "stale_generation" };
    }
    const cas = casRoleRunTransition(latest, {
      expectedRevision: latest.revision,
      expectedControllerEpoch: latest.controllerEpoch,
      to: latest.state,
      mutate: draft => {
        draft.sessions = pulled.sessions;
        draft.archiveReceipt = pulled.receipt;
        draft.transcriptRef = pulled.receipt.transcriptRef;
        draft.archiveReadable = true;
        draft.archiveUnreadable = false;
        draft.archiveError = null;
        return draft;
      },
    });
    if (!cas.ok) return { ok: false, reason: cas.code };
    const saved = await roleRunStore.replace(cas.record, { expectedKubeResourceVersion: latest.kubeResourceVersion });
    if (!saved.ok) return { ok: false, reason: saved.code };
    return { ok: true, receipt: pulled.receipt, record: saved.record, verification };
  }

  async function sleep(name, reason) {
    // Control-plane pull archive before sleeping a disposable role run.
    // On the 2-hour cutoff, never commit a receipt while a turn may still be running: scale compute to 0 and retain storage.
    if (roleRunStore && roleArchive && isRoleRunName(name) && reason !== "two-hour role limit") {
      await archiveRoleRun(name, { reason: `pre_sleep:${reason}` }).catch(e => log(`workspaced: pre-sleep archive failed for ${name}: ${e.message}`));
    }
    await provider.scale(name, 0);
    roleStarts.delete(name);
    cache.at = -Infinity;
    log(`workspaced: slept ${name} (${reason})`);
  }

  async function reconcileRoleRuns() {
    if (!roleRunStore) return { fenced: [], deleted: [], retained: [] };
    const records = await roleRunStore.list().catch(() => []);
    const live = new Map((await refresh().catch(() => [])).map(w => [w.name, w]));
    const summary = { fenced: [], deleted: [], retained: [] };
    for (const initial of records) {
      if (!initial || initial.state === "deleted" || isPrimeRoleRun(initial)) continue;
      let record = initial;
      const name = record.workspaceName || record.runId;
      const w = live.get(name) || null;
      const h = w && w.state !== "sleeping" ? await health(name) : null;
      const inFlightCount = inflight.get(name) || 0;
      const activeTurn = inFlightCount > 0 || h?.busy === true;
      const activityKnown = w?.state === "sleeping" ? true : (h !== null && typeof h.busy === "boolean");
      const disconnected = w ? (w.state !== "sleeping" && h === null) : false;
      const observedLastUsed = Math.max(
        isFiniteNumber(record.lastUsedAt) ? record.lastUsedAt : 0,
        lastUsed.get(name) ?? 0,
      ) || record.lastUsedAt;
      const observed = {
        ...record,
        activeTurn,
        activity: activityKnown ? "known" : "unknown",
        disconnected,
        lastUsedAt: observedLastUsed,
      };

      if (record.state === "active") {
        const fenced = fenceRoleRun(observed, {
          now: now(),
          expectedRevision: record.revision,
          expectedControllerEpoch: record.controllerEpoch,
          controllerId,
        });
        if (!fenced.ok) {
          summary.retained.push({ runId: record.runId, state: record.state, reasons: fenced.reasons });
          continue;
        }
        const saved = await roleRunStore.replace(fenced.record, { expectedKubeResourceVersion: record.kubeResourceVersion });
        if (!saved.ok) {
          summary.retained.push({ runId: record.runId, state: record.state, reasons: [saved.code] });
          continue;
        }
        record = saved.record;
        summary.fenced.push(record.runId);
      }

      if (record.state === "fenced" || record.state === "deleting") {
        if (record.controllerRestarted || record.cleanupInterrupted || record.resumeRequired ||
            (controllerId && record.cleanupOwner && record.cleanupOwner !== controllerId)) {
          const resumed = resumeRoleRunCleanup(record, {
            expectedRevision: record.revision,
            expectedControllerEpoch: record.controllerEpoch,
            controllerId,
          });
          if (!resumed.ok) {
            summary.retained.push({ runId: record.runId, state: record.state, reasons: resumed.reasons || [resumed.code] });
            continue;
          }
          const saved = await roleRunStore.replace(resumed.record, { expectedKubeResourceVersion: record.kubeResourceVersion });
          if (!saved.ok) {
            summary.retained.push({ runId: record.runId, state: record.state, reasons: [saved.code] });
            continue;
          }
          record = saved.record;
        }

        if (record.state === "fenced" && roleArchive && w && w.state !== "sleeping") {
          const existingArchive = record.archiveReceipt
            ? await roleArchive.verifyArchive(record.archiveReceipt, { record }).catch(() => ({ ok: false, readable: false }))
            : null;
          if (!existingArchive?.ok || !existingArchive?.readable) {
            const archived = await archiveRoleRun(name, { reason: "fenced_drain" });
            if (archived.ok && archived.record) record = archived.record;
          }
        }
        if (w && w.state !== "sleeping" && !activeTurn) {
          await provider.scale(name, 0).catch(e => log(`workspaced: could not stop fenced ${name}: ${e.message}`));
          roleStarts.delete(name);
          cache.at = -Infinity;
        }

        if (!rolePurgeEnabled) {
          summary.retained.push({ runId: record.runId, state: record.state, reasons: ["purge_disabled"] });
          continue;
        }

        const archiveVerification = roleArchive && record.archiveReceipt
          ? await roleArchive.verifyArchive(record.archiveReceipt, { record })
          : { ok: false, readable: false, reason: "missing_receipt" };

        const targetCheck = {
          ...record,
          activeTurn: false,
          activity: "known",
          disconnected: false,
          resources: (record.resources || []).map(res => {
            if (res.kind === "sandbox" && w?.uid) return { ...res, actualUid: w.uid };
            return res;
          }),
        };

        if (record.state === "fenced") {
          const begin = beginRoleRunDeletion(targetCheck, {
            now: now(),
            expectedRevision: record.revision,
            expectedControllerEpoch: record.controllerEpoch,
            archiveVerification,
            controllerId,
          });
          if (!begin.ok) {
            log(`workspaced: retaining fenced role run ${record.runId}: ${(begin.reasons || []).join(", ")}`);
            summary.retained.push({ runId: record.runId, state: record.state, reasons: begin.reasons });
            continue;
          }
          const saved = await roleRunStore.replace(begin.record, { expectedKubeResourceVersion: record.kubeResourceVersion });
          if (!saved.ok) {
            summary.retained.push({ runId: record.runId, state: record.state, reasons: [saved.code] });
            continue;
          }
          record = saved.record;
        }

        if (record.state === "deleting") {
          const delCheck = roleRunDeletionEligibility({
            ...record,
            activeTurn: false,
            activity: "known",
            disconnected: false,
          }, { now: now(), archiveVerification, controllerId });
          if (!delCheck.eligible) {
            summary.retained.push({ runId: record.runId, state: record.state, reasons: delCheck.reasons });
            continue;
          }
          try {
            await provider.remove(name, {
              purge: true,
              provider: record.provider || "openshell",
              expectedPvcUid: record.pvcUid || null,
              expectedSandboxUid: record.sandboxUid || null,
            });
          } catch (e) {
            log(`workspaced: UID-bound cleanup retained ${record.runId}: ${e.message}`);
            summary.retained.push({ runId: record.runId, state: record.state, reasons: [e.code || "delete_failed"] });
            continue;
          }
          const done = completeRoleRunDeletion({
            ...record,
            activeTurn: false,
            activity: "known",
            disconnected: false,
            deletedUids: [record.sandboxUid, record.pvcUid].filter(Boolean),
          }, {
            now: now(),
            expectedRevision: record.revision,
            expectedControllerEpoch: record.controllerEpoch,
            archiveVerification,
            controllerId,
          });
          if (done.ok) {
            const saved = await roleRunStore.replace(done.record, { expectedKubeResourceVersion: record.kubeResourceVersion });
            if (saved.ok) summary.deleted.push(record.runId);
          }
        }
      }
    }
    return summary;
  }

  // Busy = a request in flight (hooks, setup, bang commands) or the worker
  // reporting an agent turn; background processes the agent left don't count.
  async function sweep() {
    if (idleMs || isRole) {
      for (const w of await refresh()) {
        if (roleStarts.has(w.name) && now() - roleStarts.get(w.name) >= roleLimitMs) {
          await sleep(w.name, "two-hour role limit").catch(e => log(`workspaced: could not stop ${w.name}: ${e.message}`));
          continue;
        }
        if (!idleMs) continue;
        if (now() - (lastUsed.get(w.name) ?? now()) < idleMs || !await evictable(w)) continue;
        await sleep(w.name, "idle").catch(e => log(`workspaced: could not sleep ${w.name}: ${e.message}`));
      }
    }
    await reconcileRoleRuns().catch(e => log(`workspaced: role run reconcile error: ${e.message}`));
    await makeRoom(null);
    await upgrade();
  }

  // Move workers onto workspaced's image: sleeping ones now (free), awake
  // ones only when idle, since it restarts them.
  async function upgrade() {
    if (!provider.upgrade) return;
    for (const w of await refresh()) {
      if (!w.outdated || (w.state !== "sleeping" && !await evictable(w))) continue;
      await provider.upgrade(w.name).then(() => log(`workspaced: upgraded ${w.name}`), e => log(`workspaced: could not upgrade ${w.name}: ${e.message}`));
    }
  }
  const timer = (idleMs || maxAwake || isRole) && sweepMs ? setInterval(() => sweep().catch(() => {}), sweepMs) : null;
  timer?.unref?.();
  if (timer) setTimeout(() => sweep().catch(() => {}), 0).unref?.();

  return {
    info, touch, lastUsedAt, busy, ensureAwake, sleep, sweep, refresh, makeRoom, archiveRoleRun, reconcileRoleRuns,
    // Clears a failed worker and makes room first, like a wake. The route refuses asleep and busy workers.
    async restart(name) {
      if (!provider.restart) throw Object.assign(new Error("restart unsupported"), { status: 501, code: "restart_unsupported" });
      await makeRoom(name, 1).catch(() => {});
      await provider.restart(name);
      cache.at = -Infinity;
      touch(name);
      log(`workspaced: restarted ${name}`);
    },
    begin(name) { inflight.set(name, (inflight.get(name) || 0) + 1); touch(name); },
    end(name) { inflight.set(name, Math.max(0, (inflight.get(name) || 1) - 1)); touch(name); },
    stop() { clearInterval(timer); },
  };
}

// ---------------------------------------------------------------------------
// Role-run expiry and monotonic state eligibility (B4.3).
//
// Pure, fake-clock decision helpers. They report whether a run may be fenced
// or its storage deleted, and what the next state would be. They never call
// Kubernetes, never delete a PVC, and never mutate the record they inspect.
// Any uncertainty retains storage.
// ---------------------------------------------------------------------------

export const ROLE_RUN_IDLE_MS = 30 * 60 * 1000;
// The two-hour execution cutoff only stops an awake worker; it is never
// permission to delete a run or its storage.
export const ROLE_EXECUTION_CUTOFF_MS = 2 * 60 * 60_000;
export const ROLE_RUN_STATES = Object.freeze(["active", "fenced", "deleting", "deleted"]);
export const ROLE_RUN_STATE_ORDER = Object.freeze({ active: 0, fenced: 1, deleting: 2, deleted: 3 });

const isFiniteNumber = value => typeof value === "number" && Number.isFinite(value);
const isTrue = value => value === true;

function revisionOf(record) {
  if (!record || typeof record !== "object") return undefined;
  if (isFiniteNumber(record.revision)) return record.revision;
  if (isFiniteNumber(record.resourceVersion)) return record.resourceVersion;
  return undefined;
}

// A prime run (or a persistent prime workspace) is never expired, fenced or deleted.
export function isPrimeRoleRun(record) {
  if (!record || typeof record !== "object") return false;
  return record.kind === "prime" ||
    isTrue(record.prime) ||
    isTrue(record.primeStorage) ||
    isTrue(record.persistentPrime) ||
    isTrue(record.persistent) ||
    record.workspaceKind === "prime" ||
    record.binding?.kind === "prime" ||
    isTrue(record.binding?.prime) ||
    isTrue(record.binding?.primeStorage) ||
    isTrue(record.binding?.persistentPrime) ||
    record.binding?.workspaceKind === "prime" ||
    (Array.isArray(record.resources) && record.resources.some(resource => isTrue(resource?.prime)));
}

// States may only move forward: active -> fenced -> deleting -> deleted.
export function isMonotonicRoleStateTransition(fromState, toState) {
  const from = ROLE_RUN_STATE_ORDER[fromState];
  const to = ROLE_RUN_STATE_ORDER[toState];
  if (from === undefined || to === undefined) return false;
  return to >= from;
}

function cloneRecord(record) {
  try {
    return structuredClone(record);
  } catch {
    return { ...record };
  }
}

function sortedSessions(sessions) {
  return Array.isArray(sessions) ? sessions.map(String).sort() : null;
}

function sessionsMatch(left, right) {
  const a = sortedSessions(left);
  const b = sortedSessions(right);
  if (!a || !b || a.length !== b.length) return false;
  return a.every((value, index) => value === b[index]);
}

// Reasons that always retain storage: prime, live turn, unknown activity,
// uncertain clock/timestamps, follow-up race, or interrupted controller cleanup.
function roleRunRetentionReasons(record, { now, controllerId } = {}) {
  const reasons = [];
  const add = reason => { if (!reasons.includes(reason)) reasons.push(reason); };

  if (isPrimeRoleRun(record)) add("prime_protected");
  if (isTrue(record.activeTurn) || isTrue(record.busy) || isTrue(record.inflight) || isTrue(record.turnActive)) {
    add("active_turn");
  }
  if (record.activity !== "known" || isTrue(record.disconnected) || record.connected === false) {
    add("unknown_activity");
  }
  if (isTrue(record.clockUncertain) || !isFiniteNumber(now)) add("uncertain_clock");
  if (!isFiniteNumber(record.lastUsedAt)) add("missing_timestamp");
  else if (isFiniteNumber(now) && record.lastUsedAt > now) add("clock_skew");
  if (isTrue(record.followUpPending) || isTrue(record.followUpInFlight) ||
      isTrue(record.pendingFollowUp) || isTrue(record.followUpRace)) {
    add("followup_race");
  }
  if (isTrue(record.controllerRestarted) || isTrue(record.cleanupInterrupted) || isTrue(record.resumeRequired)) {
    add("controller_restart");
  }
  if (controllerId && record.cleanupOwner && record.cleanupOwner !== controllerId) {
    add("controller_restart");
  }
  return reasons;
}

// Receipt reasons: deletion is never eligible without a readable, matching receipt
// for this run's current generation, full session set and transcript reference.
function roleRunReceiptReasons(record, { verifyArchive, archiveVerification } = {}) {
  const reasons = [];
  const add = reason => { if (!reasons.includes(reason)) reasons.push(reason); };
  const receipt = record.archiveReceipt;
  if (!receipt || typeof receipt !== "object") {
    add("missing_receipt");
    return reasons;
  }
  if (!receipt.transcriptRef) add("missing_transcript");
  if (receipt.runId !== record.runId) add("receipt_run_mismatch");
  if (receipt.generation !== record.generation) add("generation_mismatch");
  if (!sessionsMatch(receipt.sessions, record.sessions)) add("incomplete_sessions");
  if (record.archiveReadable === false || isTrue(record.archiveUnreadable) || record.archiveError) {
    add("unreadable_receipt");
  }

  let verified;
  let unreadable = false;
  if (typeof verifyArchive === "function") {
    try {
      verified = verifyArchive(receipt);
    } catch {
      unreadable = true;
    }
    if (!unreadable && (!verified || typeof verified !== "object" || typeof verified.then === "function" ||
        verified.ok === false || verified.readable === false)) {
      unreadable = true;
    }
  } else if (archiveVerification !== undefined) {
    verified = archiveVerification;
    if (!verified || typeof verified !== "object" || typeof verified.then === "function" ||
        verified.ok === false || verified.readable === false) {
      unreadable = true;
    }
  }
  if (unreadable) {
    add("unreadable_receipt");
  } else if (verified) {
    if (verified.runId !== undefined &&
        (verified.runId !== record.runId || verified.runId !== receipt.runId)) {
      add("receipt_run_mismatch");
    }
    if (verified.generation !== undefined && verified.generation !== record.generation) {
      add("generation_mismatch");
    }
    if (verified.sessions !== undefined && !sessionsMatch(verified.sessions, record.sessions)) {
      add("incomplete_sessions");
    }
    if (verified.transcriptRef !== undefined && verified.transcriptRef !== receipt.transcriptRef) {
      add("receipt_mismatch");
    }
  }
  return reasons;
}

// Idle expiry eligibility: only active, idle (30m), non-prime runs with known
// activity and a certain clock may be fenced. Fencing never deletes storage.
export function roleRunExpiryEligibility(record, { now } = {}) {
  if (!record || typeof record !== "object") {
    return { eligible: false, action: "none", reasons: ["missing_record"], retain: true, state: null, idleMs: null };
  }
  const reasons = [];
  const add = reason => { if (!reasons.includes(reason)) reasons.push(reason); };
  if (record.state !== "active") add(record.state === undefined ? "missing_state" : "not_active");
  for (const reason of roleRunRetentionReasons(record, { now })) add(reason);

  const idleMs = isFiniteNumber(now) && isFiniteNumber(record.lastUsedAt) ? now - record.lastUsedAt : null;
  if (reasons.length === 0 && idleMs !== null && idleMs < ROLE_RUN_IDLE_MS) add("not_idle");
  if (reasons.length === 0 && idleMs === null) add("uncertain_clock");

  const eligible = reasons.length === 0;
  return {
    eligible,
    action: eligible ? "fence" : "none",
    reasons,
    retain: true,
    state: record.state,
    idleMs,
    idleTtlMs: ROLE_RUN_IDLE_MS,
  };
}

// Deletion eligibility: only a fenced/deleting run with a verified archive receipt
// for the exact current generation/session set may have its storage deleted.
// This reports the decision and the UID-bound targets; it never deletes anything.
export function roleRunDeletionEligibility(record, { now, verifyArchive, archiveVerification, controllerId } = {}) {
  if (!record || typeof record !== "object") {
    return { eligible: false, action: "none", reasons: ["missing_record"], retain: true, state: null, targets: [] };
  }
  const reasons = [];
  const add = reason => { if (!reasons.includes(reason)) reasons.push(reason); };
  const state = record.state;
  if (state === "deleted") add("already_deleted");
  else if (state !== "fenced" && state !== "deleting") add("not_fenced");
  for (const reason of roleRunRetentionReasons(record, { now, controllerId })) add(reason);
  if (!isFiniteNumber(record.controllerEpoch) || record.controllerEpoch <= 0) add("stale_controller");
  for (const reason of roleRunReceiptReasons(record, { verifyArchive, archiveVerification })) add(reason);

  const targets = [];
  if (Array.isArray(record.resources)) {
    for (const resource of record.resources) {
      if (!resource || typeof resource !== "object") { add("invalid_resource"); continue; }
      if (isTrue(resource.prime)) { add("prime_protected"); continue; }
      if (!resource.uid) { add("missing_uid"); continue; }
      const currentUid = resource.actualUid ?? resource.currentUid;
      if (currentUid !== undefined && currentUid !== resource.uid) { add("uid_mismatch"); continue; }
      targets.push({ kind: resource.kind ?? null, name: resource.name ?? null, uid: resource.uid });
    }
  }

  const eligible = reasons.length === 0;
  return {
    eligible,
    action: eligible ? "delete_storage" : "none",
    reasons,
    retain: state !== "deleted" && !eligible,
    state,
    generation: record.generation,
    controllerEpoch: record.controllerEpoch,
    targets: eligible ? targets : [],
  };
}

// Durable compare-and-swap on (resourceVersion/revision, controllerEpoch), enforcing
// monotonic state transitions. Returns the next record; never mutates the input.
export function casRoleRunTransition(record, options = {}) {
  const {
    expectedRevision,
    expectedResourceVersion,
    expectedControllerEpoch,
    expectedEpoch,
    to,
    mutate,
  } = options;
  if (!record || typeof record !== "object") return { ok: false, code: "missing_record" };

  const currentRevision = revisionOf(record);
  const expectedRev = expectedResourceVersion !== undefined ? expectedResourceVersion : expectedRevision;
  if (!isFiniteNumber(expectedRev)) return { ok: false, code: "missing_revision", revision: currentRevision };
  if (!isFiniteNumber(currentRevision) || currentRevision !== expectedRev) {
    return { ok: false, code: "revision_conflict", revision: currentRevision };
  }

  const expected = expectedControllerEpoch !== undefined ? expectedControllerEpoch : expectedEpoch;
  const currentEpoch = record.controllerEpoch;
  const state = record.state;
  const epochRequired = state === "fenced" || state === "deleting";
  if (epochRequired && !isFiniteNumber(expected)) {
    return { ok: false, code: "missing_controller_epoch", revision: currentRevision, controllerEpoch: currentEpoch };
  }
  if (isFiniteNumber(expected) && currentEpoch !== expected) {
    return { ok: false, code: "stale_controller", revision: currentRevision, controllerEpoch: currentEpoch };
  }
  if (ROLE_RUN_STATE_ORDER[to] === undefined) {
    return { ok: false, code: "unknown_state", state: to, revision: currentRevision };
  }
  if (!isMonotonicRoleStateTransition(state, to)) {
    return { ok: false, code: "illegal_transition", from: state, to, revision: currentRevision };
  }

  const next = cloneRecord(record);
  next.state = to;
  if (typeof mutate === "function") {
    const mutated = mutate(next) ?? next;
    if (!mutated || typeof mutated !== "object" || mutated.state !== to) {
      return { ok: false, code: "illegal_transition", from: state, to: mutated?.state ?? null, revision: currentRevision };
    }
    next.state = mutated.state;
    for (const [key, value] of Object.entries(mutated)) next[key] = value;
  }
  next.revision = currentRevision + 1;
  if (Object.prototype.hasOwnProperty.call(record, "resourceVersion")) next.resourceVersion = next.revision;
  return { ok: true, code: "ok", record: next };
}

// active -> fenced after the 30-minute idle TTL (never for primes or live/unknown runs).
export function fenceRoleRun(record, { now, expectedRevision, expectedResourceVersion, controllerId } = {}) {
  const eligibility = roleRunExpiryEligibility(record, { now });
  if (!eligibility.eligible) {
    return { ok: false, code: "not_eligible", reasons: eligibility.reasons, retained: true, eligibility };
  }
  const result = casRoleRunTransition(record, {
    expectedRevision,
    expectedResourceVersion,
    to: "fenced",
    mutate: draft => {
      draft.controllerEpoch = (isFiniteNumber(draft.controllerEpoch) ? draft.controllerEpoch : 0) + 1;
      draft.fencedBy = controllerId ?? null;
      draft.fencedAt = now;
      return draft;
    },
  });
  if (!result.ok) return { ...result, reasons: [result.code], retained: true };
  return { ok: true, code: "fenced", record: result.record, retained: true };
}

// fenced -> deleting once cleanup preconditions (including a verified archive receipt) hold.
export function beginRoleRunDeletion(record, {
  now, expectedRevision, expectedResourceVersion, expectedControllerEpoch,
  verifyArchive, archiveVerification, controllerId,
} = {}) {
  const eligibility = roleRunDeletionEligibility(record, {
    now, verifyArchive, archiveVerification, controllerId,
  });
  if (!eligibility.eligible) {
    return { ok: false, code: "not_eligible", reasons: eligibility.reasons, retained: eligibility.retain, eligibility };
  }
  const result = casRoleRunTransition(record, {
    expectedRevision,
    expectedResourceVersion,
    expectedControllerEpoch,
    to: "deleting",
    mutate: draft => {
      draft.cleanupStartedAt = now;
      draft.cleanupOwner = controllerId ?? null;
      return draft;
    },
  });
  if (!result.ok) return { ...result, reasons: [result.code], retained: true };
  return { ok: true, code: "deleting", record: result.record, retained: true, targets: eligibility.targets };
}

// deleting -> deleted with tombstone and transcript reference. Never calls delete APIs.
export function completeRoleRunDeletion(record, {
  now, expectedRevision, expectedResourceVersion, expectedControllerEpoch,
  verifyArchive, archiveVerification, controllerId,
} = {}) {
  if (!record || typeof record !== "object") {
    return { ok: false, code: "missing_record", reasons: ["missing_record"], retained: true };
  }
  if (record.state !== "deleting") {
    const code = record.state === "deleted" ? "already_deleted" : "not_deleting";
    return { ok: false, code, reasons: [code], retained: record.state !== "deleted" };
  }
  const eligibility = roleRunDeletionEligibility(record, {
    now, verifyArchive, archiveVerification, controllerId,
  });
  if (!eligibility.eligible) {
    return { ok: false, code: "not_eligible", reasons: eligibility.reasons, retained: eligibility.retain, eligibility };
  }
  const result = casRoleRunTransition(record, {
    expectedRevision,
    expectedResourceVersion,
    expectedControllerEpoch,
    to: "deleted",
    mutate: draft => {
      draft.deletedAt = isFiniteNumber(now) ? now : null;
      draft.tombstone = true;
      draft.transcriptRef = draft.archiveReceipt?.transcriptRef ?? draft.transcriptRef ?? null;
      draft.deletedUids = Array.isArray(draft.deletedUids) ? draft.deletedUids : [];
      return draft;
    },
  });
  if (!result.ok) return { ...result, reasons: [result.code], retained: true };
  return { ok: true, code: "deleted", record: result.record, retained: false, targets: eligibility.targets };
}

// Resume interrupted cleanup after a controller restart by bumping controllerEpoch via CAS.
// Preserves the current state (fenced stays fenced until a verified archive receipt gates
// beginRoleRunDeletion; deleting stays deleting so cleanup resumes idempotently).
export function resumeRoleRunCleanup(record, {
  expectedRevision, expectedResourceVersion, expectedControllerEpoch, controllerId,
} = {}) {
  if (!record || typeof record !== "object") return { ok: false, code: "missing_record", retained: true };
  if (record.state === "deleted") return { ok: false, code: "already_deleted", retained: false };
  if (record.state !== "fenced" && record.state !== "deleting") {
    return { ok: false, code: "not_fenced", retained: true };
  }
  const result = casRoleRunTransition(record, {
    expectedRevision,
    expectedResourceVersion,
    expectedControllerEpoch,
    to: record.state,
    mutate: draft => {
      draft.controllerEpoch = (isFiniteNumber(draft.controllerEpoch) ? draft.controllerEpoch : 0) + 1;
      draft.fencedBy = controllerId ?? draft.fencedBy ?? null;
      draft.cleanupOwner = controllerId ?? null;
      draft.controllerRestarted = false;
      draft.cleanupInterrupted = false;
      draft.resumeRequired = false;
      return draft;
    },
  });
  if (!result.ok) return { ...result, reasons: [result.code], retained: true };
  return { ok: true, code: "resumed", record: result.record, retained: true };
}

// Pure sweep: reports which runs are eligible to fence at `now`; mutates nothing.
export function sweepRoleRunExpiry(records, { now } = {}) {
  const list = Array.isArray(records)
    ? records
    : records && typeof records === "object" ? Object.values(records) : [];
  const eligible = [];
  const retained = [];
  for (const record of list) {
    const eligibility = roleRunExpiryEligibility(record, { now });
    const runId = record?.runId ?? null;
    if (eligibility.eligible) {
      eligible.push({ runId, revision: revisionOf(record), controllerEpoch: record.controllerEpoch });
    } else {
      retained.push({ runId, state: record?.state ?? null, reasons: eligibility.reasons });
    }
  }
  return { at: isFiniteNumber(now) ? now : null, eligible, retained };
}
