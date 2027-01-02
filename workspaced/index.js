import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { casRoleRunTransition, createLifecycle, fenceRoleRun, beginRoleRunDeletion, completeRoleRunDeletion, PASSIVE, upstreamFetch, upstreamOf } from "./lifecycle.js";
import { CHATS_WORKSPACE, isRoleRunName, validName, workspaceNaming } from "./manifests.js";
import { grantAllows, parseGrants, resolveGrant, withGrantCheck } from "./grants.js";
import { createPrimesLoader, mergeGrants } from "./primes.js";
import { createAgentGrantsLoader, loadClusterServiceUrls, mergeAgentGrants } from "./agent-grants.js";
import { createModelAuthManager } from "./model-auth.js";
import { followWorkspaceImage } from "./image-ref.js";
import { openshellConfig, openshellProvider, withOpenShell } from "./openshell.js";
import { createPrimeDeliverer, createWorkerDms } from "./dm.js";
import { createPrimeDmHub } from "./prime-dm.js";
import { callerAllows, createCallers, isFullCaller } from "./callers.js";
import { createS3RoleArchive, roleArchiveConfig } from "./role-archive.js";
import { allocateRoleRunId, allocateUuid, createInitialRoleRunRecord, createKubeRoleRunStore, createMemoryRoleRunStore, requestFingerprint, roleGrantDigest } from "./role-run-store.js";

// Hop-by-hop and length/encoding headers; fetch() re-frames bodies itself.
const DROP_HEADERS = ["connection", "keep-alive", "transfer-encoding", "upgrade", "host", "content-length", "content-encoding", "authorization"];

// workspaced: manages codeless chats, primes, and OpenShell role sandboxes,
// holds grants, and routes API traffic to each workspace's worker.
// auth "network" means a NetworkPolicy admits only web; otherwise a bearer token.
export function createWorkspaced({
  provider, grants = parseGrants(""), primes = null, modelAuth = null, token, auth = "token",
  fetchImpl = upstreamFetch, lifecycle = null,
  callers = null, callersDir = "", roleGrants = null, primeGrants = null,
  roleRunStore = createMemoryRoleRunStore(), roleArchive = null, rolePurgeEnabled = false,
  controllerId = null, now = Date.now, log = console.log,
}) {
  if (auth !== "network" && !token && !callers && !callersDir) throw new Error("WORKSPACED_TOKEN is required unless WORKSPACED_AUTH=network");
  const effectiveLifecycle = lifecycle || createLifecycle({
    provider, fetchImpl, idleMs: 0, roleRunStore, roleArchive, rolePurgeEnabled, controllerId, now, log,
  });
  const currentGrants = () => (typeof grants === "function" ? grants() : grants);
  const currentRoleGrants = () => (typeof roleGrants === "function" ? roleGrants() : roleGrants) || {};
  const currentPrimeGrants = () => (typeof primeGrants === "function" ? primeGrants() : primeGrants) || {};
  const authCallers = auth === "network" ? null : callers ?? createCallers({ dir: callersDir, legacyToken: token || "", log });
  const app = new Hono();
  const named = handler => async c => {
    const name = c.req.param("name");
    return validName(name) ? handler(c, name) : c.json({ error: "invalid_name" }, 400);
  };

  function classifyGrant(name) {
    if (!name) return { kind: "other", grant: null };
    const role = currentRoleGrants()[name];
    if (role?.role) return { kind: "role", grant: role };
    const prime = currentPrimeGrants()[name];
    if (prime && !prime.role) return { kind: "prime", grant: prime };
    const fallback = currentGrants()[name] || null;
    if (fallback?.role) return { kind: "role", grant: fallback };
    return { kind: "other", grant: fallback };
  }

  function primeRoleAllowed(primeHeader, grantName, { workspace = null, project = null } = {}) {
    if (!primeHeader) return { ok: false, message: "role sandboxes require the x-pi-prime header" };
    const loaded = primes?.get?.() || { primes: {} };
    const prime = loaded.primes?.[primeHeader];
    if (!prime) return { ok: false, message: "unknown prime" };
    const classified = classifyGrant(grantName);
    if (classified.kind !== "role" || !classified.grant?.role) return { ok: false, message: "not a role sandbox" };
    if (!Array.isArray(prime.roles) || !prime.roles.includes(classified.grant.role)) return { ok: false, message: "role is not listed for this prime" };
    const expectedRepo = `project:${primeHeader}-${grantName}`;
    if (workspace) {
      if (workspace.repository !== expectedRepo) return { ok: false, message: "workspace does not belong to this prime" };
    } else if (project) {
      if (project !== `${primeHeader}-${grantName}`) return { ok: false, message: "role workspace does not belong to this prime" };
      if (Array.isArray(classified.grant.repos) && !classified.grant.repos.includes(`project:${project}`)) return { ok: false, message: "role is not granted to this project" };
    }
    return { ok: true };
  }

  function verifyRoleRunAccess(record, { caller, prime = null, requireActive = false } = {}) {
    if (!record) return { ok: false, status: 404, error: "no_such_run", message: "role run record not found" };
    if (record.caller !== caller) {
      return { ok: false, status: 403, error: "role_run_forbidden", message: "role run belongs to another caller" };
    }
    if (caller === "prime-runner") {
      if (!prime || record.prime !== prime) {
        return { ok: false, status: 403, error: "role_run_forbidden", message: "role run belongs to another prime" };
      }
      const loaded = primes?.get?.() || { primes: {} };
      const primeDef = loaded.primes?.[prime];
      if (!primeDef || !Array.isArray(primeDef.roles) || !primeDef.roles.includes(record.role)) {
        return { ok: false, status: 403, error: "role_grant_changed", message: "role is no longer listed for this prime" };
      }
    }
    const liveGrant = currentGrants()[record.grant];
    if (!liveGrant || liveGrant.role !== record.role || !grantAllows(liveGrant, record.repository) || roleGrantDigest(liveGrant) !== record.grantDigest) {
      return { ok: false, status: 403, error: "role_grant_changed", message: "role grant was removed or changed" };
    }
    if (requireActive && record.state !== "active") {
      const error = record.state === "fenced" ? "role_run_fenced" : "role_run_expired";
      return { ok: false, status: 409, error, message: `role run ${record.runId} is ${record.state} and cannot accept new work` };
    }
    return { ok: true };
  }

  function handleFromRecord(record) {
    return {
      name: record.workspaceName || record.runId,
      workspaceName: record.workspaceName || record.runId,
      runId: record.runId,
      uuid: record.uuid,
      owner: record.owner,
      caller: record.caller,
      ...(record.prime ? { prime: record.prime } : {}),
      project: record.project,
      projectId: record.projectId,
      repository: record.repository,
      grant: record.grant,
      role: record.role,
      pinnedDigest: record.pinnedDigest,
      digest: record.grantDigest,
      sandboxUid: record.sandboxUid,
      pvcUid: record.pvcUid,
      volumeUid: record.pvcUid,
      state: record.state,
      generation: record.generation,
      sessions: record.sessions || [],
      transcriptRef: record.transcriptRef || null,
      tombstone: Boolean(record.tombstone),
    };
  }

  function parseRoute(method, path, purge) {
    if (path === "/v1/workspaces" && method === "GET") return { action: "read" };
    if (path === "/v1/grants" && method === "GET") return { action: "read" };
    if (path === "/v1/primes" && method === "GET") return { action: "read" };
    if (path === "/v1/model-auth/status" && method === "GET") return { action: "read" };
    if (path === "/v1/workspaces" && method === "POST") return { action: "create" };
    if (path === "/v1/model-auth" && (method === "PUT" || method === "PATCH")) return { action: "model-auth" };
    const runMatch = /^\/v1\/role-runs\/([^/]+)(\/archive)?$/.exec(path);
    if (runMatch && method === "GET") {
      let runId;
      try { runId = decodeURIComponent(runMatch[1]); } catch { return { action: "unknown" }; }
      return { action: runMatch[2] ? "role_run_archive" : "role_run_read", runId };
    }
    const match = /^\/v1\/workspaces\/([^/]+)(\/.*)?$/.exec(path);
    if (!match) return { action: "unknown" };
    let name;
    try { name = decodeURIComponent(match[1]); } catch { return { action: "unknown" }; }
    const rest = match[2] || "";
    if (!rest) {
      if (method === "DELETE") return { action: purge ? "purge" : "delete", workspaceName: name };
      return { action: "unknown", workspaceName: name };
    }
    const routes = [
      ["/wake", "POST", "wake"], ["/restart", "POST", "restart"], ["/reset", "POST", "reset"],
      ["/reload", "POST", "reload"], ["/sleep", "POST", "sleep"], ["/pin", "PUT", "pin"],
      ["/consolidate", "POST", "consolidate"], ["/grant", "PUT", "grant"],
    ];
    for (const [suffix, routeMethod, action] of routes) {
      if (rest === suffix && method === routeMethod) return { action, workspaceName: name };
    }
    if (rest === "/api" || rest.startsWith("/api/")) return { action: "api", workspaceName: name, rest };
    return { action: "unknown", workspaceName: name };
  }

  function shouldLog(route, method, status) {
    if (status === 403) return true;
    if (route.action === "read" || route.action === "unknown") return false;
    if (route.action === "api") {
      if (["GET", "HEAD", "OPTIONS"].includes(method)) return false;
      if (route.rest && PASSIVE.test(route.rest)) return false;
    }
    return true;
  }

  app.get("/healthz", c => c.json({ ok: true }));
  app.use("/v1/*", async (c, next) => {
    const caller = auth === "network" ? "local" : authCallers.identify(c.req.header("authorization"))?.name || null;
    if (!caller) return c.json({ error: "unauthorized" }, 401);
    const route = parseRoute(c.req.method, c.req.path, c.req.query("purge") === "1");
    const prime = String(c.req.header("x-pi-prime") || "").trim() || null;
    c.set("caller", caller);
    c.set("prime", prime);
    let workspaceName = route.workspaceName || route.runId || null;
    let grantName = null;
    let kind = "other";

    // Tracked disposable role runs (r-<12hex>) fail closed on missing records, cross-owner access,
    // or changed grants for EVERY caller (including full callers such as pi-web).
    if (route.workspaceName && isRoleRunName(route.workspaceName)) {
      const record = await roleRunStore.get(route.workspaceName);
      if (!record) {
        log(JSON.stringify({ event: "workspaced.request", caller, prime, action: route.action, workspace: workspaceName, grant: null, status: 403 }));
        return c.json({ error: "role_run_missing_record", message: "role run has no durable control-plane record" }, 403);
      }
      grantName = record.grant;
      kind = "role";
      if (!isFullCaller(caller) && !callerAllows(caller, route.action, "role")) {
        log(JSON.stringify({ event: "workspaced.request", caller, prime, action: route.action, workspace: workspaceName, grant: grantName, status: 403 }));
        return c.json({ error: "caller_not_allowed", message: `caller may not ${route.action} a role sandbox` }, 403);
      }
      const requireActive = ["wake", "restart", "reload"].includes(route.action);
      const access = verifyRoleRunAccess(record, { caller, prime, requireActive });
      if (!access.ok) {
        log(JSON.stringify({ event: "workspaced.request", caller, prime, action: route.action, workspace: workspaceName, grant: grantName, status: access.status }));
        return c.json({ error: access.error, message: access.message }, access.status);
      }
      c.set("roleRunRecord", record);
      await next();
      const status = c.res?.status ?? 500;
      if (shouldLog(route, c.req.method, status)) {
        log(JSON.stringify({ event: "workspaced.request", caller, prime, action: route.action, workspace: workspaceName, grant: grantName, status }));
      }
      return;
    }

    if (route.action === "create") {
      const body = await c.req.raw.clone().json().catch(() => null);
      if (body?.chats === true) {
        workspaceName = CHATS_WORKSPACE;
        grantName = "default";
      } else {
        workspaceName = typeof body?.project === "string" ? body.project.trim() || null : null;
        grantName = typeof body?.grant === "string" && body.grant.trim() ? body.grant.trim() : "default";
        kind = classifyGrant(grantName).kind;
      }
    }
    if (!isFullCaller(caller)) {
      let allowed = false;
      let message = "";
      if (route.action === "read" || route.action === "role_run_read" || route.action === "role_run_archive") {
        allowed = true;
      } else if (route.action === "unknown") {
        message = "unknown route";
      } else if (route.action === "create") {
        allowed = callerAllows(caller, "create", kind);
        if (allowed && caller === "prime-runner" && kind === "role") {
          const check = primeRoleAllowed(prime, grantName, { project: workspaceName });
          allowed = check.ok;
          message = check.message || "";
        } else if (allowed && caller === "prime-runner" && kind === "prime") {
          const grant = classifyGrant(grantName).grant;
          if (!grant || workspaceName !== grant.name) { allowed = false; message = "prime workspace name does not match its grant"; }
        }
        if (!allowed && !message) message = `caller may not create a ${kind} sandbox`;
      } else if (["wake", "sleep", "restart", "reload", "consolidate", "api", "delete", "purge"].includes(route.action)) {
        let workspace = null;
        if (workspaceName) {
          const list = await provider.list().catch(() => null);
          workspace = list?.find?.(w => w.name === workspaceName) || null;
        }
        if (!workspace) {
          message = "workspace not found or not allowed";
        } else {
          grantName = workspace.grant || "default";
          const classified = classifyGrant(grantName);
          kind = classified.kind;
          allowed = callerAllows(caller, route.action, kind);
          if (allowed && caller === "prime-runner" && kind === "role") {
            const check = primeRoleAllowed(prime, grantName, { workspace });
            allowed = check.ok;
            message = check.message || "";
          }
          if (!allowed && !message) message = `caller may not ${route.action} a ${kind} sandbox`;
        }
      } else {
        message = `caller may not ${route.action}`;
      }
      if (!allowed) {
        log(JSON.stringify({ event: "workspaced.request", caller, prime, action: route.action, workspace: workspaceName, grant: grantName, status: 403 }));
        return c.json({ error: "caller_not_allowed", message: message || `caller ${caller} is not allowed` }, 403);
      }
    } else if (route.workspaceName && route.action !== "read" && route.action !== "create") {
      const list = await provider.list().catch(() => []);
      const workspace = list.find?.(w => w.name === workspaceName);
      if (workspace?.grant) grantName = workspace.grant;
    }
    await next();
    const status = c.res?.status ?? 500;
    if (shouldLog(route, c.req.method, status)) {
      log(JSON.stringify({ event: "workspaced.request", caller, prime, action: route.action, workspace: workspaceName, grant: grantName, status }));
    }
  });

  app.get("/v1/workspaces", async c => {
    const caller = c.get("caller");
    const prime = c.get("prime");
    const rawList = await provider.list();
    // Hide foreign-owner or orphaned disposable role runs (r-<12hex>) so callers never poll/403 on each other's runs.
    const records = rawList.some(w => isRoleRunName(w.name))
      ? new Map((await roleRunStore.list().catch(() => [])).map(r => [r.runId, r]))
      : null;
    const list = records
      ? rawList.filter(w => {
          if (!isRoleRunName(w.name)) return true;
          const rec = records.get(w.name);
          if (!rec) return false;
          if (rec.caller !== caller) return false;
          if (caller === "prime-runner" && rec.prime !== prime) return false;
          return true;
        })
      : rawList;
    if (c.req.query("detail") !== "1") return c.json({ workspaces: list });
    const usage = await provider.usage?.() ?? null;
    const workspaces = await Promise.all(list.map(async w => ({
      ...w, lastUsed: effectiveLifecycle.lastUsedAt(w.name), busy: await effectiveLifecycle.busy(w.name), usage: usage?.[w.name] ?? null,
    })));
    return c.json({ workspaces, usageAvailable: usage !== null });
  });

  app.get("/v1/role-runs/:runId", async c => {
    const runId = c.req.param("runId");
    if (!isRoleRunName(runId)) return c.json({ error: "invalid_run_id" }, 400);
    const record = await roleRunStore.get(runId);
    const access = verifyRoleRunAccess(record, { caller: c.get("caller"), prime: c.get("prime") });
    if (!access.ok) return c.json({ error: access.error, message: access.message }, access.status);
    return c.json(handleFromRecord(record));
  });

  app.get("/v1/role-runs/:runId/archive", async c => {
    const runId = c.req.param("runId");
    if (!isRoleRunName(runId)) return c.json({ error: "invalid_run_id" }, 400);
    const record = await roleRunStore.get(runId);
    const access = verifyRoleRunAccess(record, { caller: c.get("caller"), prime: c.get("prime") });
    if (!access.ok) return c.json({ error: access.error, message: access.message }, access.status);
    if (!roleArchive) return c.json({ error: "archive_unconfigured", message: "role archive store is not configured" }, 503);
    const archived = await roleArchive.readArchivedRun(record);
    if (!archived) return c.json({ error: "archive_not_found", message: "no readable archive exists for this run" }, 404);
    return c.json({
      runId: record.runId,
      state: record.state,
      transcriptRef: record.transcriptRef || archived.manifest?.transcriptRef || null,
      manifest: archived.manifest,
      sessions: archived.sessions,
    });
  });

  // Grant shapes, optionally only those a repository may use (the add-project picker).
  app.get("/v1/grants", c => {
    const repository = c.req.query("repository");
    const shown = Object.values(currentGrants()).filter(g => !repository || grantAllows(g, repository));
    return c.json({ grants: shown });
  });

  app.get("/v1/primes", c => {
    const loaded = primes?.get?.() || { primes: {}, error: null };
    return c.json({ primes: Object.values(loaded.primes), ...(loaded.error ? { error: loaded.error } : {}) });
  });

  app.post("/v1/workspaces", async c => {
    const caller = c.get("caller");
    const prime = c.get("prime");
    const body = await c.req.json().catch(() => null);
    // The chats worker holds plain codeless chats and only uses a grant any project may use.
    if (body?.chats === true) {
      const grant = resolveGrant(currentGrants(), body.grant, null);
      await effectiveLifecycle.makeRoom(CHATS_WORKSPACE, 1).catch(() => {});
      await provider.create({ name: CHATS_WORKSPACE, repository: null, grant });
      return c.json({ name: CHATS_WORKSPACE }, 201);
    }
    // Interactive per-repo and non-OpenShell dev project workers are retired; only OpenShell
    // prime and role sandboxes may be created here (interactive dev runs on tau/laptop via remote control).
    const project = typeof body?.project === "string" ? body.project.trim() : "";
    if (!project) {
      return c.json({
        error: "interactive_project_workers_retired",
        message: "Interactive repository workers are retired; use a remote machine or an OpenShell prime/role grant.",
      }, 400);
    }
    if (!validName(project)) return c.json({ error: "invalid_project" }, 400);
    const repository = `project:${project}`;
    const grant = resolveGrant(currentGrants(), body.grant, repository);
    if (grant.provider !== "openshell") {
      return c.json({
        error: "interactive_project_workers_retired",
        message: "Interactive dev project workers are retired; use a remote machine or an OpenShell prime/role grant.",
      }, 400);
    }

    // Disposable role runs: allocate opaque r-<12hex>, bind authenticated caller (ignore caller-supplied owner),
    // reserve durable ConfigMap BEFORE creating exclusive storage, and return the full bound handle.
    if (classifyGrant(grant.name).kind === "role") {
      const grantDigest = roleGrantDigest(grant);
      const idempotencyKey = String(c.req.header("idempotency-key") || body?.idempotencyKey || "").trim() || null;
      const clientFingerprint = typeof body?.fingerprint === "string" ? body.fingerprint : (typeof body?.task === "string" ? body.task : null);
      const fingerprint = requestFingerprint({ caller, prime, project, repository, grant: grant.name, role: grant.role, pinnedDigest: grantDigest, clientFingerprint });
      let runId = allocateRoleRunId();
      let claimedIdem = false;

      if (idempotencyKey) {
        const claim = await roleRunStore.claimIdempotency({ caller, idempotencyKey, fingerprint, runId });
        if (!claim.ok) {
          return c.json({ error: "idempotency_conflict", message: "idempotency key was already used for a different request" }, 409);
        }
        if (!claim.created) {
          const existing = await roleRunStore.get(claim.runId);
          if (!existing) return c.json({ error: "role_run_in_progress", message: "run creation for this idempotency key is still in progress" }, 409);
          const access = verifyRoleRunAccess(existing, { caller, prime });
          if (!access.ok) return c.json({ error: access.error, message: access.message }, access.status);
          return c.json(handleFromRecord(existing), 200);
        }
        claimedIdem = true;
      }

      // Reserve the durable ConfigMap record before creating cluster resources so partial failures stay trackable.
      let reserved = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        const initial = createInitialRoleRunRecord({
          runId,
          uuid: allocateUuid(),
          caller,
          prime,
          project,
          repository,
          grant: grant.name,
          role: grant.role,
          grantDigest,
          provider: grant.provider || "openshell",
          idempotencyKey,
          fingerprint,
          now: now(),
        });
        const res = await roleRunStore.create(initial);
        if (res.ok) { reserved = res.record; break; }
        if (res.code === "already_exists" && !claimedIdem) { runId = allocateRoleRunId(); continue; }
        if (claimedIdem) await roleRunStore.releaseIdempotency({ caller, idempotencyKey });
        return c.json({ error: "run_allocation_conflict", message: "could not reserve unique role run record" }, 409);
      }

      await effectiveLifecycle.makeRoom(runId, 1).catch(() => {});
      let created;
      try {
        created = await provider.create({ name: runId, repository, grant, exclusive: true });
      } catch (err) {
        if (claimedIdem) await roleRunStore.releaseIdempotency({ caller, idempotencyKey });
        const partialPvcUid = err?.pvcUid || null;
        const fenced = casRoleRunTransition(reserved, {
          expectedRevision: reserved.revision,
          expectedControllerEpoch: reserved.controllerEpoch,
          to: "fenced",
          mutate: draft => {
            draft.fencedAt = now();
            if (partialPvcUid) {
              draft.pvcUid = partialPvcUid;
              draft.resources = [{ kind: "pvc", name: `ws-${runId}`, uid: partialPvcUid, prime: false }];
            }
            return draft;
          },
        });
        if (fenced.ok) await roleRunStore.replace(fenced.record, { expectedKubeResourceVersion: reserved.kubeResourceVersion }).catch(() => {});
        throw err;
      }

      const pvcUid = created?.pvcUid || created?.volumeUid || null;
      const sandboxUid = created?.sandboxUid || created?.uid || null;
      const resources = [
        ...(sandboxUid ? [{ kind: "sandbox", name: `ws-${runId}`, uid: sandboxUid, prime: false }] : []),
        ...(pvcUid ? [{ kind: "pvc", name: `ws-${runId}`, uid: pvcUid, prime: false }] : []),
      ];
      const bound = casRoleRunTransition(reserved, {
        expectedRevision: reserved.revision,
        expectedControllerEpoch: reserved.controllerEpoch,
        to: "active",
        mutate: draft => {
          draft.sandboxUid = sandboxUid;
          draft.pvcUid = pvcUid;
          draft.resources = resources;
          return draft;
        },
      });
      let finalRecord = reserved;
      if (bound.ok) {
        const saved = await roleRunStore.replace(bound.record, { expectedKubeResourceVersion: reserved.kubeResourceVersion });
        if (saved.ok) finalRecord = saved.record;
      }
      return c.json(handleFromRecord(finalRecord), 201);
    }

    await effectiveLifecycle.makeRoom(project, 1).catch(() => {}); // best effort; never blocks adding a sandbox
    await provider.create({ name: project, repository, grant });
    return c.json({ name: project }, 201);
  });

  app.delete("/v1/workspaces/:name", async c => {
    const name = c.req.param("name");
    if (!validName(name)) return c.json({ error: "invalid_name" }, 400);
    const purge = c.req.query("purge") === "1";
    if (isRoleRunName(name)) {
      let record = await roleRunStore.get(name);
      if (!record) return c.json({ error: "no_such_run" }, 404);
      if (record.state === "deleted") return c.json({ ok: true, state: "deleted", tombstone: true });
      if (purge) {
        if (!rolePurgeEnabled) {
          return c.json({ error: "role_purge_disabled", message: "role storage purge is disabled until staging proof and explicit authorization" }, 403);
        }
        if (await effectiveLifecycle.busy(name)) {
          return c.json({ error: "role_run_busy", message: `cannot purge role run ${name} while a turn is active` }, 409);
        }
        const archiveVerification = roleArchive && record.archiveReceipt
          ? await roleArchive.verifyArchive(record.archiveReceipt, { record })
          : { ok: false, readable: false, reason: "missing_receipt" };
        if (!archiveVerification?.ok || !archiveVerification?.readable) {
          return c.json({ error: "archive_required", message: `cannot purge role run ${name}: ${archiveVerification?.reason || "missing verified archive"}` }, 409);
        }
        if (record.state === "active") {
          const fenced = fenceRoleRun({ ...record, activeTurn: false, activity: "known", disconnected: false, lastUsedAt: 0 }, {
            now: now(),
            expectedRevision: record.revision,
            expectedControllerEpoch: record.controllerEpoch,
            controllerId,
          });
          if (!fenced.ok) return c.json({ error: "fence_failed", reasons: fenced.reasons }, 409);
          const saved = await roleRunStore.replace(fenced.record, { expectedKubeResourceVersion: record.kubeResourceVersion });
          if (!saved.ok) return c.json({ error: saved.code }, 409);
          record = saved.record;
        }
        if (record.state === "fenced") {
          const begin = beginRoleRunDeletion({ ...record, activeTurn: false, activity: "known", disconnected: false }, {
            now: now(),
            expectedRevision: record.revision,
            expectedControllerEpoch: record.controllerEpoch,
            archiveVerification,
            controllerId,
          });
          if (!begin.ok) return c.json({ error: "deletion_not_eligible", reasons: begin.reasons }, 409);
          const saved = await roleRunStore.replace(begin.record, { expectedKubeResourceVersion: record.kubeResourceVersion });
          if (!saved.ok) return c.json({ error: saved.code }, 409);
          record = saved.record;
        }
        await provider.remove(name, {
          purge: true,
          provider: record.provider || "openshell",
          expectedPvcUid: record.pvcUid || null,
          expectedSandboxUid: record.sandboxUid || null,
        });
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
          await roleRunStore.replace(done.record, { expectedKubeResourceVersion: record.kubeResourceVersion });
        }
        return c.json({ ok: true, state: "deleted", tombstone: true, transcriptRef: record.transcriptRef || record.archiveReceipt?.transcriptRef || null });
      }
      await provider.remove(name, {
        purge: false,
        provider: record.provider || "openshell",
        expectedSandboxUid: record.sandboxUid || null,
      });
      if (record.state === "active") {
        const fenced = casRoleRunTransition(record, {
          expectedRevision: record.revision,
          expectedControllerEpoch: record.controllerEpoch,
          to: "fenced",
          mutate: draft => { draft.fencedAt = now(); return draft; },
        });
        if (fenced.ok) {
          await roleRunStore.replace(fenced.record, { expectedKubeResourceVersion: record.kubeResourceVersion }).catch(() => {});
        }
      }
      return c.json({ ok: true });
    }
    await provider.remove(name, { purge });
    return c.json({ ok: true });
  });

  app.post("/v1/workspaces/:name/wake", named(async (c, name) => {
    effectiveLifecycle.touch(name);
    return await effectiveLifecycle.ensureAwake(name) ? c.json({ ok: true }) : await starting(c, name);
  }));
  // Busy workers refuse disruptive actions (sleep, restart, reset) unless ?force=1.
  const refuseBusy = async (c, name) => c.req.query("force") !== "1" && await effectiveLifecycle.busy(name)
    ? c.json({ error: "workspace_busy", name, message: "This project is busy. Try again when it is idle, or force it." }, 409)
    : null;
  // Restart and reset need an awake worker; a sleeping one is never woken by them.
  const refuseAsleep = async (c, name) => (await effectiveLifecycle.info(name))?.state === "sleeping"
    ? c.json({ error: "asleep", name, message: "This project is asleep. Wake it first." }, 409)
    : null;
  app.post("/v1/workspaces/:name/restart", named(async (c, name) => {
    const refusal = await refuseAsleep(c, name) || await refuseBusy(c, name);
    if (refusal) return refusal;
    await effectiveLifecycle.restart(name);
    return c.json({ ok: true });
  }));
  app.post("/v1/workspaces/:name/reset", named(async (c, name) => {
    const body = await c.req.json().catch(() => null);
    if (body?.confirm !== name) return c.json({ error: "confirm_required", message: `Send {"confirm": "${name}"} to wipe this project's data.` }, 400);
    const refusal = await refuseAsleep(c, name) || await refuseBusy(c, name);
    if (refusal) return refusal;
    await provider.reset(name);
    return c.json({ ok: true });
  }));
  // Re-fetches the profile and dotfiles resources and reloads Pi; the worker answers 409 when busy.
  app.post("/v1/workspaces/:name/reload", named(async (c, name) => {
    const refusal = await refuseAsleep(c, name);
    if (refusal) return refusal;
    const up = upstreamOf(provider, name);
    if (!up) return c.json({ error: "workspace_unavailable", name }, 502);
    if (up.error) return c.json({ error: up.error.code, name, message: up.error.message }, 502);
    effectiveLifecycle.begin(name);
    try {
      const res = await fetchImpl(`${up.url}/api/pi/reload`, { method: "POST", headers: up.headers, agent: up.agent, signal: AbortSignal.timeout(120_000) });
      return c.json(await res.json().catch(() => ({ error: "workspace_unavailable", name })), res.status);
    } catch {
      return c.json({ error: "workspace_unavailable", name }, 502);
    } finally {
      effectiveLifecycle.end(name);
    }
  }));
  app.post("/v1/workspaces/:name/sleep", named(async (c, name) => {
    const refusal = await refuseBusy(c, name);
    if (refusal) return refusal;
    await lifecycle.sleep(name, "requested");
    return c.json({ ok: true });
  }));
  app.put("/v1/workspaces/:name/pin", named(async (c, name) => {
    const body = await c.req.json().catch(() => null);
    await provider.setPinned(name, !!body?.pinned);
    lifecycle.touch(name);
    return c.json({ ok: true, pinned: !!body?.pinned });
  }));

  app.post("/v1/workspaces/:name/consolidate", named(async (c, name) => {
    if (!provider.consolidate) return c.json({ error: "consolidate_unsupported" }, 501);
    const body = await c.req.json().catch(() => ({}));
    const allGrants = currentGrants();
    const w = (await provider.list()).find(x => x.name === name);
    const grant = w ? allGrants[w.grant] : allGrants[name];
    if (!grant?.memory) return c.json({ error: "memory_not_enabled", message: `workspace ${name} does not have canonical memory enabled` }, 400);
    const model = typeof body?.model === "string" && body.model.trim() ? body.model.trim() : null;
    const result = await provider.consolidate(name, { model });
    return c.json({ ok: true, workspace: name, result });
  }));

  app.put("/v1/workspaces/:name/grant", named(async (c, name) => {
    const body = await c.req.json().catch(() => null);
    const w = (await provider.list()).find(x => x.name === name);
    if (!w) return c.json({ error: "no_such_workspace" }, 404);
    const grant = resolveGrant(currentGrants(), body?.grant, w.repository);
    if (!provider.setGrant) return c.json({ error: "grants_unsupported" }, 501);
    await provider.setGrant(name, grant);
    return c.json({ ok: true, grant: grant.name });
  }));

  app.get("/v1/model-auth/status", c => c.json(modelAuth ? modelAuth.status() : { owned: false, providers: [] }));

  const updateModelAuth = async (c, { merge = false } = {}) => {
    const content = await c.req.text();
    let parsed;
    try { parsed = JSON.parse(content); } catch { parsed = null; }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return c.json({ error: "invalid_model_auth" }, 400);
    if (modelAuth) {
      const result = await modelAuth.put(content, { merge });
      return c.json(result);
    }
    await provider.setModelAuth(content);
    return c.json({ ok: true, owned: false });
  };
  app.put("/v1/model-auth", c => updateModelAuth(c, { merge: false }));
  app.patch("/v1/model-auth", c => updateModelAuth(c, { merge: true }));

  app.all("/v1/workspaces/:name/api/*", async c => {
    const name = c.req.param("name");
    if (!validName(name)) return c.json({ error: "invalid_name" }, 400);
    const rest = c.req.path.slice(`/v1/workspaces/${name}`.length);
    const active = !PASSIVE.test(rest);
    const isMutating = active && !["GET", "HEAD", "OPTIONS"].includes(c.req.method);
    const roleRun = isRoleRunName(name);

    // For tracked role runs, invalidate any prior archive receipt and bump generation via durable CAS
    // BEFORE dispatching active mutations to the worker; reject fenced/expired runs without dispatching.
    if (roleRun && active) {
      const rec = await roleRunStore.get(name);
      const access = verifyRoleRunAccess(rec, { caller: c.get("caller"), prime: c.get("prime"), requireActive: true });
      if (!access.ok) return c.json({ error: access.error, message: access.message }, access.status);
      if (isMutating) {
        const bumped = casRoleRunTransition(rec, {
          expectedRevision: rec.revision,
          expectedControllerEpoch: rec.controllerEpoch,
          to: "active",
          mutate: draft => {
            draft.generation = (draft.generation || 1) + 1;
            draft.archiveReceipt = null;
            draft.lastUsedAt = now();
            return draft;
          },
        });
        if (!bumped.ok) return c.json({ error: "role_run_fenced", message: "role run could not accept mutation" }, 409);
        const saved = await roleRunStore.replace(bumped.record, { expectedKubeResourceVersion: rec.kubeResourceVersion });
        if (!saved.ok) return c.json({ error: "role_run_conflict", message: "concurrent role run state transition; retry" }, 409);
      }
    }

    // Web's own polling never wakes a worker; anything the user does does.
    const w = PASSIVE.test(rest) ? await effectiveLifecycle.info(name) : null;
    if (PASSIVE.test(rest)) {
      if (w?.state === "sleeping") return c.json({ error: "workspace_sleeping", name }, 503);
      // A failed worker would otherwise pass its gateway's own 412 to web's polling.
      if (w?.provider === "openshell" && w?.problem?.fatal) return await starting(c, name);
    } else if (!await effectiveLifecycle.ensureAwake(name)) return await starting(c, name);
    const up = upstreamOf(provider, name);
    if (!up) return c.json({ error: "workspace_unavailable", name }, 502);
    if (up.error) return c.json({ error: up.error.code, name, message: up.error.message }, 502);
    const raw = c.req.url;
    const search = raw.includes("?") ? raw.slice(raw.indexOf("?")) : "";
    const target = up.url + rest + search;
    const headers = new Headers(c.req.raw.headers);
    for (const h of DROP_HEADERS) headers.delete(h);
    for (const [k, v] of Object.entries(up.headers)) headers.set(k, v);
    const hasBody = !["GET", "HEAD"].includes(c.req.method);
    let upstream;
    if (active) effectiveLifecycle.begin(name);
    try {
      upstream = await fetchImpl(target, { method: c.req.method, headers, agent: up.agent, body: hasBody ? c.req.raw.body : undefined, duplex: "half", signal: c.req.raw.signal, redirect: "manual" });
    } catch {
      return c.json({ error: "workspace_unavailable", name }, 502);
    } finally {
      if (active) effectiveLifecycle.end(name);
    }
    // The gateway answers 412 for a sandbox that isn't serving yet; web's polling should see a starting worker.
    if (!active && w?.provider === "openshell" && upstream.status === 412) {
      await upstream.body?.cancel().catch(() => {});
      return await starting(c, name);
    }
    const out = new Headers(upstream.headers);
    for (const h of DROP_HEADERS) out.delete(h);

    // Track session IDs created on a role run in its durable ConfigMap record.
    if (roleRun && c.req.method === "POST" && /^\/api\/projects\/[^/]+\/sessions$/.test(rest) && upstream.status >= 200 && upstream.status < 300) {
      const bodyText = await upstream.text().catch(() => "");
      try {
        const parsed = JSON.parse(bodyText);
        if (typeof parsed?.id === "string" && parsed.id.trim()) {
          const rec = await roleRunStore.get(name);
          if (rec && rec.state === "active") {
            const nextSessions = [...new Set([...(rec.sessions || []), parsed.id.trim()])].sort();
            const updated = casRoleRunTransition(rec, {
              expectedRevision: rec.revision,
              expectedControllerEpoch: rec.controllerEpoch,
              to: "active",
              mutate: draft => { draft.sessions = nextSessions; draft.lastUsedAt = now(); return draft; },
            });
            if (updated.ok) await roleRunStore.replace(updated.record, { expectedKubeResourceVersion: rec.kubeResourceVersion }).catch(() => {});
          }
        }
      } catch { /* non-JSON upstream body; pass through unchanged */ }
      return new Response(bodyText, { status: upstream.status, headers: out });
    }

    return new Response(upstream.body, { status: upstream.status, headers: out });
  });

  async function starting(c, name) {
    const w = await effectiveLifecycle.info(name).catch(() => null);
    if (w?.problem?.fatal) return c.json({ error: "workspace_failed", name, problem: w.problem, message: `This project's worker is not running. ${w.problem.message}` }, 503);
    c.header("retry-after", "5");
    return c.json({ error: "workspace_starting", name, message: "This project is starting. Try again in a few seconds." }, 503);
  }

  app.onError((e, c) => c.json({ error: e.code || "internal_error", message: e.message }, e.status || 500));
  return app;
}

async function providerFromEnv(grants, env = process.env, localOptions = {}) {
  if ((env.WORKSPACED_PROVIDER || "local") === "kubernetes") {
    const { inClusterKube } = await import("./kube.js");
    const { kubernetesConfig, kubernetesProvider } = await import("./kubernetes.js");
    return kubernetesProvider({ kube: inClusterKube(), config: kubernetesConfig(env), grants });
  }
  const { localProvider } = await import("./local.js");
  const provider = localProvider({ root: env.WORKSPACED_ROOT || `${env.HOME}/.pi-workspaced`, ...localOptions });
  await provider.init();
  return provider;
}

// Everything workspaced needs from its environment; shared by the standalone
// gateway below and the one web embeds (embedded.js).
export async function workspacedFromEnv(env = process.env, { token = env.WORKSPACED_TOKEN, auth = env.WORKSPACED_AUTH, local = {} } = {}) {
  const staticGrants = parseGrants(env.WORKSPACED_GRANTS || "");
  const serviceUrls = loadClusterServiceUrls(env);
  const agentGrants = env.WORKSPACED_AGENT_GRANTS_DIR ? createAgentGrantsLoader(env.WORKSPACED_AGENT_GRANTS_DIR, { serviceUrls }) : null;
  const primes = env.WORKSPACED_PRIMES_DIR
    ? createPrimesLoader(env.WORKSPACED_PRIMES_DIR, { getPermissionCatalog: agentGrants ? () => agentGrants.get() : null, serviceUrls })
    : null;
  const getGrants = () => mergeAgentGrants(mergeGrants(staticGrants, primes?.get().grants), agentGrants?.get().grants);
  const dmPort = Number(env.WORKSPACED_DM_PORT || 3151);
  const primeDmUrl = String(env.WORKSPACED_PRIME_DM_URL || `http://pi-workspaced.pi-workspaced.svc.cluster.local:${dmPort}`).trim().replace(/\/+$/, "");
  const primeDmParsed = (() => { try { const u = new URL(primeDmUrl); return { host: u.hostname, port: Number(u.port) || dmPort }; } catch { return { host: "pi-workspaced.pi-workspaced.svc.cluster.local", port: dmPort }; } })();
  let primeDeliverer = null;
  const primeDmHub = env.SWITCHBOARD_RELAY_URL && env.SWITCHBOARD_RELAY_TOKEN
    ? createPrimeDmHub({
        relayUrl: String(env.SWITCHBOARD_RELAY_URL).trim(),
        relayToken: String(env.SWITCHBOARD_RELAY_TOKEN).trim(),
        hostName: String(env.SWITCHBOARD_PRIME_HOST || "prime").trim() || "prime",
        getPrimeNames: () => Object.keys(primes?.get().primes || {}),
        getPrimeAuthorities: name => primes?.get().primes?.[name]?.authorities || [],
        deliverToPrime: (name, msg) => primeDeliverer(name, msg),
      })
    : null;
  const primeDmConfig = primeDmHub?.enabled
    ? {
        enabled: true,
        url: primeDmUrl,
        host: primeDmParsed.host,
        port: primeDmParsed.port,
        isPrime: name => primeDmHub.isPrime(name),
        tokenForPrime: name => primeDmHub.tokenForPrime(name),
      }
    : null;
  const raw = await providerFromEnv(getGrants(), env, local);
  const config = openshellConfig(env);
  const needsKube = (env.WORKSPACED_PROVIDER || "local") === "kubernetes" || Boolean(config);
  const kubeClient = needsKube ? (await import("./kube.js")).inClusterKube() : null;
  const openshell = config && openshellProvider({ kube: kubeClient, config, grants: getGrants, primeDm: primeDmConfig });
  const provider = withGrantCheck(withOpenShell(raw, openshell), getGrants);
  const roleRunStore = kubeClient
    ? createKubeRoleRunStore({ kube: kubeClient, namespace: env.WORKSPACED_NAMESPACE || "pi-workspaced", naming: workspaceNaming(env) })
    : createMemoryRoleRunStore();
  const roleArchive = createS3RoleArchive(roleArchiveConfig(env));
  const rolePurgeEnabled = ["1", "true", "yes", "on"].includes(String(env.WORKSPACED_ROLE_PURGE_ENABLED || "0").trim().toLowerCase());
  const controllerId = env.HOSTNAME || `workspaced-${allocateUuid().slice(0, 8)}`;
  const idleMinutes = Number(env.WORKSPACED_IDLE_MINUTES ?? 0);
  const maxAwake = Number(env.WORKSPACED_MAX_AWAKE ?? 3);
  const lifecycle = createLifecycle({
    provider, idleMs: idleMinutes * 60_000, maxAwake,
    isRole: w => w.provider === "openshell" && Boolean(getGrants()[w.grant]?.role),
    roleRunStore, roleArchive, rolePurgeEnabled, controllerId,
  });
  primeDeliverer = createPrimeDeliverer({ provider, lifecycle });
  const ownOAuth = ["1", "true", "yes", "on"].includes(String(env.WORKSPACED_OWN_OAUTH || "").trim().toLowerCase());
  const modelAuth = createModelAuthManager({
    ownOAuth,
    storage: {
      read: () => raw.getModelAuthSource?.() ?? null,
      write: content => raw.setModelAuthSource?.(content),
    },
    publish: content => provider.setModelAuth(content),
  });
  await modelAuth.init();
  const app = createWorkspaced({
    provider, grants: getGrants, primes, modelAuth, lifecycle, token, auth,
    callersDir: env.WORKSPACED_CALLERS_DIR || "",
    roleGrants: () => agentGrants?.get().grants || {},
    primeGrants: () => primes?.get().grants || {},
    roleRunStore, roleArchive, rolePurgeEnabled, controllerId,
  });
  // Existing workers keep the manifest they were created with; re-apply the current one (Kubernetes
  // only rolls a worker whose template actually changed, e.g. new env).
  const refreshGrants = async () => {
    const current = getGrants();
    if (provider.setGrant) for (const w of await provider.list().catch(() => [])) {
      const grant = current[w.grant];
      if (grant && !w.provider) await provider.setGrant(w.name, grant).catch(e => console.warn(`workspaced: could not refresh ${w.name}: ${e.message}`));
    }
  };
  // Off unless it has its own token or Prime Switchboard DMs are enabled.
  const dms = (env.WORKSPACED_DM_TOKEN || primeDmHub?.enabled)
    ? createWorkerDms({ provider, lifecycle, token: env.WORKSPACED_DM_TOKEN || "", primeDmHub, primeBrief: name => primes?.brief(name) || "" })
    : null;
  return { app, dms, primeDmHub, provider: raw, modelAuth, refreshGrants };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 3150);
  const env = process.env.WORKSPACED_PROVIDER === "kubernetes" ? await followWorkspaceImage(process.env) : process.env;
  const { app, dms, primeDmHub, refreshGrants } = await workspacedFromEnv(env);
  serve({ fetch: app.fetch, port, hostname: process.env.WORKSPACED_HOST || "0.0.0.0" });
  console.log(`workspaced (${process.env.WORKSPACED_PROVIDER || "local"}) → :${port}`);
  if (dms) {
    const dmPort = Number(process.env.WORKSPACED_DM_PORT || 3151);
    serve({ fetch: dms.fetch, port: dmPort, hostname: process.env.WORKSPACED_HOST || "0.0.0.0" });
    console.log(`workspaced worker DMs → :${dmPort}`);
  }
  primeDmHub?.start();
  await refreshGrants();
}
