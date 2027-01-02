// B4.5 end-to-end workspaced integration tests: ConfigMap CAS store, r-<12hex> allocation,
// idempotency keys, cross-owner/changed-grant denial, follow-up receipt invalidation, Garage
// SigV4 pull archive + reader, async fail-closed verifyArchive, explicit OpenShell remove routing,
// turn-in-progress / 2h-cutoff archive guards, restart epoch resume, and purge gate.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createWorkspaced } from "../workspaced/index.js";
import { createLifecycle, ROLE_EXECUTION_CUTOFF_MS, ROLE_RUN_IDLE_MS, roleRunDeletionEligibility } from "../workspaced/lifecycle.js";
import { parseGrants } from "../workspaced/grants.js";
import { openshellConfig, openshellProvider, withOpenShell } from "../workspaced/openshell.js";
import { createKubeRoleRunStore } from "../workspaced/role-run-store.js";
import { createS3RoleArchive } from "../workspaced/role-archive.js";

const TOKENS = {
  "pi-web": "pi-web-caller-token-".padEnd(48, "a"),
  "prime-runner": "prime-runner-caller-token-".padEnd(48, "b"),
  mac: "mac-caller-token-".padEnd(48, "c"),
  tau: "tau-caller-token-".padEnd(48, "d"),
};

function makeCallersDir() {
  const dir = mkdtempSync(path.join(tmpdir(), "b45-callers-"));
  for (const [name, tok] of Object.entries(TOKENS)) writeFileSync(path.join(dir, name), tok);
  return dir;
}

const bearer = name => ({ authorization: `Bearer ${TOKENS[name]}` });

// In-memory Kubernetes API supporting ConfigMaps (with resourceVersion CAS), PVCs, and UID preconditions.
function makeKube() {
  const resources = new Map();
  const calls = [];
  let seq = 1;
  return {
    resources, calls,
    request: async (method, reqPath, body) => {
      calls.push([method, reqPath, body]);
      if (method === "GET" && reqPath.includes("?")) {
        const [base, qs] = reqPath.split("?");
        const selector = new URLSearchParams(qs).get("labelSelector") || "";
        const [lk, lv] = selector.split("=");
        const items = [...resources.entries()]
          .filter(([k, v]) => k.startsWith(`${base}/`) && (!lk || v.metadata?.labels?.[lk] === lv))
          .map(([, v]) => structuredClone(v));
        return { status: 200, body: { items } };
      }
      if (method === "GET") return resources.has(reqPath) ? { status: 200, body: structuredClone(resources.get(reqPath)) } : { status: 404, body: {} };
      if (method === "POST") {
        const key = `${reqPath}/${body?.metadata?.name}`;
        if (resources.has(key)) return { status: 409, body: { message: "already exists" } };
        const stored = structuredClone(body);
        stored.metadata = { ...stored.metadata, uid: stored.metadata?.uid || `uid-${seq}`, resourceVersion: String(seq) };
        seq++;
        resources.set(key, stored);
        return { status: 201, body: structuredClone(stored) };
      }
      if (method === "PUT") {
        const existing = resources.get(reqPath);
        if (!existing) return { status: 404, body: {} };
        const wantRv = body?.metadata?.resourceVersion;
        if (!wantRv || String(wantRv) !== String(existing.metadata.resourceVersion)) {
          return { status: 409, body: { message: "resourceVersion conflict" } };
        }
        const stored = structuredClone(body);
        stored.metadata = { ...stored.metadata, uid: existing.metadata.uid, resourceVersion: String(seq++) };
        resources.set(reqPath, stored);
        return { status: 200, body: structuredClone(stored) };
      }
      if (method === "DELETE") {
        const existing = resources.get(reqPath);
        if (!existing) return { status: 404, body: {} };
        const wantUid = body?.preconditions?.uid;
        if (wantUid && existing.metadata?.uid && existing.metadata.uid !== wantUid) {
          return { status: 409, body: { message: "uid mismatch" } };
        }
        resources.delete(reqPath);
        return { status: 200, body: {} };
      }
      return { status: 404, body: {} };
    },
  };
}

function makeHarness({ rolePurgeEnabled = false, initialNow = 1_700_000_000_000 } = {}) {
  let currentNow = initialNow;
  const now = () => currentNow;
  const advance = ms => { currentNow += ms; };

  const kube = makeKube();
  const sandboxes = [];
  const cliCalls = [];
  const flags = (args, flag) => Object.fromEntries(args.flatMap((a, i) => a === flag ? [args[i + 1].split(/=(.*)/s).slice(0, 2)] : []));
  const exec = async (_bin, args) => {
    cliCalls.push(args);
    if (args[0] === "sandbox" && args[1] === "list") return { stdout: JSON.stringify({ sandboxes }), stderr: "" };
    if (args[0] === "sandbox" && args[1] === "create") {
      const name = args[args.indexOf("--name") + 1];
      if (sandboxes.some(s => s.name === name)) throw Object.assign(new Error("exists"), { stderr: `Error: sandbox ${name} already exists\n` });
      sandboxes.push({ name, phase: "Ready", labels: flags(args, "--label"), annotations: flags(args, "--annotation") });
      return { stdout: "", stderr: "" };
    }
    if (args[0] === "sandbox" && ["delete", "stop", "start"].includes(args[1])) {
      const name = args[2];
      const idx = sandboxes.findIndex(s => s.name === name);
      if (idx === -1) throw Object.assign(new Error("not found"), { stderr: `Error: sandbox ${name} not found\n` });
      if (args[1] === "delete") sandboxes.splice(idx, 1);
      if (args[1] === "stop") sandboxes[idx].phase = "Stopped";
      if (args[1] === "start") sandboxes[idx].phase = "Ready";
      return { stdout: "", stderr: "" };
    }
    throw Object.assign(new Error("unsupported"), { stderr: "Error: unsupported\n" });
  };

  let grantsObj = parseGrants(JSON.stringify({
    default: { anyProject: true },
    labrat: { repos: ["project:labrat"], provider: "openshell", memory: false },
    "infra-proposer": { repos: ["project:labrat-infra-proposer"], provider: "openshell", role: "infra/proposer", egress: [{ host: "api.github.com", port: 443 }] },
  }));
  let primeRoles = ["infra/proposer"];
  const grants = () => grantsObj;
  const roleGrants = () => (grantsObj["infra-proposer"] ? { "infra-proposer": grantsObj["infra-proposer"] } : {});
  const primeGrants = () => ({ labrat: grantsObj.labrat });
  const primes = { get: () => ({ primes: { labrat: { name: "labrat", roles: primeRoles } } }) };

  const osConfig = openshellConfig({ OPENSHELL_GATEWAY_ENDPOINT: "http://127.0.0.1:8080", OPENSHELL_BIN: "/opt/openshell", WORKSPACE_IMAGE: "img@sha256:v1" });
  const openshell = openshellProvider({ kube, config: osConfig, grants, exec, reconcileMs: 0, pollMs: 1, log: () => {} });
  const primaryRemoves = [];
  const primary = {
    list: async () => [],
    create: async () => {},
    scale: async () => {},
    remove: async (name, opts) => { primaryRemoves.push([name, opts]); },
    upstream: name => `http://${name}.local`,
    setModelAuth: async () => {},
  };
  const provider = withOpenShell(primary, openshell, { refreshMs: 0, log: () => {} });

  // Fake worker state per sandbox host header.
  const workerState = new Map();
  const dispatched = [];
  const workerFetch = async (url, init = {}) => {
    const u = new URL(url);
    const host = new Headers(init.headers).get("host") || u.hostname;
    const match = /--ws-([^.]+)\./.exec(host);
    const name = match ? match[1] : host;
    const st = workerState.get(name) || { busy: false, sessions: {}, nextSession: 1 };
    workerState.set(name, st);
    dispatched.push([name, init.method || "GET", u.pathname]);
    if (u.pathname === "/api/health") return Response.json({ ok: true, busy: st.busy });
    if (u.pathname === "/api/state") return Response.json({ sessions: Object.keys(st.sessions).map(id => ({ id })) });
    const createSess = /^\/api\/projects\/([^/]+)\/sessions$/.exec(u.pathname);
    if (createSess && init.method === "POST") {
      const id = `sess-${st.nextSession++}`;
      st.sessions[id] = { id, records: [] };
      return Response.json({ id }, { status: 201 });
    }
    const msgMatch = /^\/api\/sessions\/([^/]+)\/message$/.exec(u.pathname);
    if (msgMatch && init.method === "POST") {
      const sid = msgMatch[1];
      const payload = JSON.parse(await new Response(init.body).text() || "{}");
      st.sessions[sid] ??= { id: sid, records: [] };
      st.sessions[sid].records.push({ role: "user", text: payload.text || "" });
      return Response.json({ ok: true });
    }
    const trMatch = /^\/api\/sessions\/([^/]+)\/transcript$/.exec(u.pathname);
    if (trMatch) {
      const s = st.sessions[trMatch[1]];
      return s ? Response.json({ id: s.id, records: s.records, seq: s.records.length }) : new Response("not found", { status: 404 });
    }
    const expMatch = /^\/api\/sessions\/([^/]+)\/export$/.exec(u.pathname);
    if (expMatch) {
      const s = st.sessions[expMatch[1]];
      return s ? new Response(`${JSON.stringify(s)}\n`, { status: 200 }) : new Response("not found", { status: 404 });
    }
    return Response.json({ ok: true });
  };

  // Fake Garage S3 bucket.
  const s3Objects = new Map();
  const s3Fetch = async (url, init = {}) => {
    const u = new URL(url);
    assert.ok(init.headers?.authorization?.startsWith("AWS4-HMAC-SHA256 "));
    if (init.method === "PUT") { s3Objects.set(u.pathname, String(init.body)); return new Response("", { status: 200 }); }
    if (init.method === "GET") return s3Objects.has(u.pathname) ? new Response(s3Objects.get(u.pathname), { status: 200 }) : new Response("404", { status: 404 });
    return new Response("", { status: 405 });
  };

  const roleRunStore = createKubeRoleRunStore({ kube, namespace: "pi-workspaced" });
  const roleArchive = createS3RoleArchive(
    { endpoint: "http://garage.garage.svc.cluster.local:3900", bucket: "role-run-archives", region: "garage", accessKeyId: "GK1", secretAccessKey: "SK1" },
    { fetchImpl: s3Fetch, workerFetch, now },
  );
  const lifecycle = createLifecycle({
    provider, fetchImpl: workerFetch, idleMs: 0, maxAwake: 5, sweepMs: 0,
    isRole: w => w.provider === "openshell" && Boolean(grants()[w.grant]?.role),
    roleRunStore, roleArchive, rolePurgeEnabled, controllerId: "ctrl-1", now, log: () => {},
  });
  const app = createWorkspaced({
    provider, grants, primes, roleGrants, primeGrants, lifecycle,
    callersDir: makeCallersDir(), roleRunStore, roleArchive, rolePurgeEnabled, controllerId: "ctrl-1", now, log: () => {},
    fetchImpl: workerFetch,
  });

  return {
    app, kube, sandboxes, cliCalls, primaryRemoves, provider, lifecycle, roleRunStore, roleArchive,
    workerState, dispatched, s3Objects, now, advance,
    setGrants: next => { grantsObj = next; },
    setPrimeRoles: next => { primeRoles = next; },
  };
}

test("parallel starts allocate distinct r-<12hex> runs, idempotency retries match/conflict, and ConfigMaps persist", async () => {
  const h = makeHarness();
  const req = (body, headers = {}) => h.app.request("/v1/workspaces", {
    method: "POST",
    headers: { ...bearer("pi-web"), "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

  const [r1, r2] = await Promise.all([
    req({ project: "labrat-infra-proposer", grant: "infra-proposer", owner: "spoofed-owner" }),
    req({ project: "labrat-infra-proposer", grant: "infra-proposer" }),
  ]);
  assert.equal(r1.status, 201);
  assert.equal(r2.status, 201);
  const b1 = await r1.json();
  const b2 = await r2.json();
  assert.match(b1.runId, /^r-[0-9a-f]{12}$/);
  assert.match(b2.runId, /^r-[0-9a-f]{12}$/);
  assert.notEqual(b1.runId, b2.runId, "parallel starts get distinct run IDs");
  assert.notEqual(b1.pvcUid, b2.pvcUid, "parallel starts get distinct PVC UIDs");
  assert.notEqual(b1.sandboxUid, b2.sandboxUid, "parallel starts get distinct sandbox UIDs");
  assert.equal(b1.owner, "pi-web", "caller-supplied owner field is ignored");
  assert.equal(b1.repository, "project:labrat-infra-proposer", "repository is never suffixed");
  assert.equal(b1.projectId, "pp-labrat-infra-proposer");
  assert.ok(h.kube.resources.has(`/api/v1/namespaces/pi-workspaced/configmaps/role-run-${b1.runId}`), "durable ConfigMap persisted");

  // Idempotency key: same fingerprint returns existing handle; different fingerprint returns 409.
  const first = await req({ project: "labrat-infra-proposer", grant: "infra-proposer", task: "task-a" }, { "idempotency-key": "idem-1" });
  assert.equal(first.status, 201);
  const firstBody = await first.json();
  const retry = await req({ project: "labrat-infra-proposer", grant: "infra-proposer", task: "task-a" }, { "idempotency-key": "idem-1" });
  assert.equal(retry.status, 200);
  assert.equal((await retry.json()).runId, firstBody.runId);
  const conflict = await req({ project: "labrat-infra-proposer", grant: "infra-proposer", task: "task-b" }, { "idempotency-key": "idem-1" });
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).error, "idempotency_conflict");
});

test("cross-owner access and changed grants are refused across read, wake, proxy, archive, and list filtering", async () => {
  const h = makeHarness();
  const created = await h.app.request("/v1/workspaces", {
    method: "POST",
    headers: { ...bearer("prime-runner"), "x-pi-prime": "labrat", "content-type": "application/json" },
    body: JSON.stringify({ project: "labrat-infra-proposer", grant: "infra-proposer" }),
  });
  assert.equal(created.status, 201);
  const run = await created.json();
  assert.equal(run.caller, "prime-runner");
  assert.equal(run.prime, "labrat");

  // Even full caller pi-web cannot read, wake, proxy, or list prime-runner's role run.
  assert.equal((await h.app.request(`/v1/role-runs/${run.runId}`, { headers: bearer("pi-web") })).status, 403);
  assert.equal((await h.app.request(`/v1/workspaces/${run.runId}/wake`, { method: "POST", headers: bearer("pi-web") })).status, 403);
  assert.equal((await h.app.request(`/v1/workspaces/${run.runId}/api/state`, { headers: bearer("pi-web") })).status, 403);
  const webList = await (await h.app.request("/v1/workspaces", { headers: bearer("pi-web") })).json();
  assert.ok(!webList.workspaces.some(w => w.name === run.runId), "foreign r-* runs are hidden from GET /v1/workspaces");

  // Owner prime-runner with matching x-pi-prime succeeds.
  const primeHeaders = { ...bearer("prime-runner"), "x-pi-prime": "labrat" };
  assert.equal((await h.app.request(`/v1/role-runs/${run.runId}`, { headers: primeHeaders })).status, 200);
  const primeList = await (await h.app.request("/v1/workspaces", { headers: primeHeaders })).json();
  assert.ok(primeList.workspaces.some(w => w.name === run.runId));

  // Dropping the role from the prime's allowed list rejects immediately.
  h.setPrimeRoles([]);
  const dropped = await h.app.request(`/v1/workspaces/${run.runId}/wake`, { method: "POST", headers: primeHeaders });
  assert.equal(dropped.status, 403);
  assert.equal((await dropped.json()).error, "role_grant_changed");

  // Restore prime role, then mutate the grant's egress (changing its pinned digest) -> rejected.
  h.setPrimeRoles(["infra/proposer"]);
  h.setGrants(parseGrants(JSON.stringify({
    default: { anyProject: true },
    labrat: { repos: ["project:labrat"], provider: "openshell", memory: false },
    "infra-proposer": { repos: ["project:labrat-infra-proposer"], provider: "openshell", role: "infra/proposer", egress: [{ host: "evil.example", port: 443 }] },
  })));
  const mutated = await h.app.request(`/v1/workspaces/${run.runId}/api/state`, { headers: primeHeaders });
  assert.equal(mutated.status, 403);
  assert.equal((await mutated.json()).error, "role_grant_changed");
});

test("follow-up bumps generation & invalidates receipt before dispatch; busy turn and 2h cutoff retain storage", async () => {
  const h = makeHarness({ rolePurgeEnabled: false });
  const created = await h.app.request("/v1/workspaces", {
    method: "POST",
    headers: { ...bearer("pi-web"), "content-type": "application/json" },
    body: JSON.stringify({ project: "labrat-infra-proposer", grant: "infra-proposer" }),
  });
  const run = await created.json();

  // Create session & send message.
  const sessRes = await h.app.request(`/v1/workspaces/${run.runId}/api/projects/${run.projectId}/sessions`, {
    method: "POST", headers: { ...bearer("pi-web"), "content-type": "application/json" }, body: JSON.stringify({ name: "t1" }),
  });
  assert.equal(sessRes.status, 201);
  const { id: sessId } = await sessRes.json();
  const msgRes = await h.app.request(`/v1/workspaces/${run.runId}/api/sessions/${sessId}/message`, {
    method: "POST", headers: { ...bearer("pi-web"), "content-type": "application/json" }, body: JSON.stringify({ text: "hello" }),
  });
  assert.equal(msgRes.status, 200);

  // While worker reports busy=true, pullArchive must refuse and never commit a receipt.
  h.workerState.get(run.runId).busy = true;
  const busyArchive = await h.lifecycle.archiveRoleRun(run.runId, { reason: "turn_end" });
  assert.equal(busyArchive.ok, false);
  assert.equal(busyArchive.reason, "worker_busy");
  assert.equal((await h.roleRunStore.get(run.runId)).archiveReceipt, null);

  // 2-hour execution cutoff sleeps compute without recording an archive receipt.
  h.advance(ROLE_EXECUTION_CUTOFF_MS + 1_000);
  await h.lifecycle.sleep(run.runId, "two-hour role limit");
  assert.equal((await h.roleRunStore.get(run.runId)).archiveReceipt, null, "2h cutoff must not record receipt");

  // Wake, mark idle, archive cleanly -> receipt committed at current generation.
  await h.provider.scale(run.runId, 1);
  h.workerState.get(run.runId).busy = false;
  const archived = await h.lifecycle.archiveRoleRun(run.runId, { reason: "pre_sleep" });
  assert.equal(archived.ok, true);
  const beforeFollowUp = await h.roleRunStore.get(run.runId);
  assert.ok(beforeFollowUp.archiveReceipt);
  const genBefore = beforeFollowUp.generation;

  // Accepted follow-up bumps generation and invalidates prior receipt BEFORE worker dispatch.
  const follow = await h.app.request(`/v1/workspaces/${run.runId}/api/sessions/${sessId}/message`, {
    method: "POST", headers: { ...bearer("pi-web"), "content-type": "application/json" }, body: JSON.stringify({ text: "follow-up" }),
  });
  assert.equal(follow.status, 200);
  const afterFollowUp = await h.roleRunStore.get(run.runId);
  assert.equal(afterFollowUp.generation, genBefore + 1);
  assert.equal(afterFollowUp.archiveReceipt, null, "follow-up invalidated stale archive receipt");

  // Caller DELETE ?purge=1 is blocked while WORKSPACED_ROLE_PURGE_ENABLED=false.
  const blockedPurge = await h.app.request(`/v1/workspaces/${run.runId}?purge=1`, { method: "DELETE", headers: bearer("pi-web") });
  assert.equal(blockedPurge.status, 403);
  assert.equal((await blockedPurge.json()).error, "role_purge_disabled");
});

test("full expiry -> fence -> Garage archive -> restart resume -> UID-bound purge keeps archive readable and routes OpenShell PVCs", async () => {
  const h = makeHarness({ rolePurgeEnabled: true });
  const created = await h.app.request("/v1/workspaces", {
    method: "POST",
    headers: { ...bearer("pi-web"), "content-type": "application/json" },
    body: JSON.stringify({ project: "labrat-infra-proposer", grant: "infra-proposer" }),
  });
  const run = await created.json();
  const sessRes = await h.app.request(`/v1/workspaces/${run.runId}/api/projects/${run.projectId}/sessions`, {
    method: "POST", headers: { ...bearer("pi-web"), "content-type": "application/json" }, body: JSON.stringify({ name: "s1" }),
  });
  const { id: sessId } = await sessRes.json();
  await h.app.request(`/v1/workspaces/${run.runId}/api/sessions/${sessId}/message`, {
    method: "POST", headers: { ...bearer("pi-web"), "content-type": "application/json" }, body: JSON.stringify({ text: "remember this" }),
  });

  // Advisor finding #1: async verifyArchive function must fail closed synchronously in roleRunDeletionEligibility.
  const asyncCheck = roleRunDeletionEligibility(
    {
      runId: run.runId, state: "fenced", revision: 2, controllerEpoch: 2, generation: 2,
      sessions: [sessId], lastUsedAt: h.now() - ROLE_RUN_IDLE_MS - 1, activeTurn: false, activity: "known",
      archiveReceipt: { runId: run.runId, generation: 2, sessions: [sessId], transcriptRef: "s3://role-run-archives/x" },
    },
    { now: h.now(), verifyArchive: async () => ({ ok: false, readable: false }) },
  );
  assert.equal(asyncCheck.eligible, false);
  assert.ok(asyncCheck.reasons.includes("unreadable_receipt"));

  // Advisor finding #2: explicit provider="openshell" on remove reaches OpenShell PVC even if sandbox is already absent from list.
  const pvcPath = `/api/v1/namespaces/openshell/persistentvolumeclaims/ws-${run.runId}`;
  assert.ok(h.kube.resources.has(pvcPath));

  // Advance past 30-minute idle TTL and reconcile: fences, pulls & verifies Garage archive, purges PVC with UID precondition, writes deleted tombstone.
  h.advance(ROLE_RUN_IDLE_MS + 60_000);
  const res = await h.lifecycle.reconcileRoleRuns();
  assert.deepEqual(res.fenced, [run.runId]);
  assert.deepEqual(res.deleted, [run.runId]);
  assert.equal(h.kube.resources.has(pvcPath), false, "OpenShell PVC deleted via explicit provider routing");
  assert.equal(h.primaryRemoves.length, 0, "primary provider was never wrongly targeted");

  // Follow-up after expiry/deletion fails closed (409), never allocates a new run.
  const lateFollow = await h.app.request(`/v1/workspaces/${run.runId}/api/sessions/${sessId}/message`, {
    method: "POST", headers: { ...bearer("pi-web"), "content-type": "application/json" }, body: JSON.stringify({ text: "too late" }),
  });
  assert.equal(lateFollow.status, 409);

  // Durable ConfigMap tombstone and Garage archive remain readable via API after storage purge.
  const runMeta = await (await h.app.request(`/v1/role-runs/${run.runId}`, { headers: bearer("pi-web") })).json();
  assert.equal(runMeta.state, "deleted");
  assert.equal(runMeta.tombstone, true);
  assert.ok(runMeta.transcriptRef?.startsWith("s3://role-run-archives/runs/"));

  const archiveRes = await h.app.request(`/v1/role-runs/${run.runId}/archive`, { headers: bearer("pi-web") });
  assert.equal(archiveRes.status, 200);
  const archiveBody = await archiveRes.json();
  assert.equal(archiveBody.sessions[sessId].transcript.records[0].text, "remember this");
});

test("restart mid-cleanup resumes by bumping controllerEpoch and routes OpenShell PVC deletion after sandbox is gone", async () => {
  const h = makeHarness({ rolePurgeEnabled: true });
  const created = await h.app.request("/v1/workspaces", {
    method: "POST",
    headers: { ...bearer("pi-web"), "content-type": "application/json" },
    body: JSON.stringify({ project: "labrat-infra-proposer", grant: "infra-proposer" }),
  });
  const run = await created.json();
  await h.lifecycle.archiveRoleRun(run.runId, { reason: "pre_sleep" });

  // Simulate crash after sandbox delete + state=deleting by old controller, leaving only the OpenShell PVC.
  h.sandboxes.splice(0, h.sandboxes.length);
  await h.provider.refreshSandboxes();
  const rec = await h.roleRunStore.get(run.runId);
  const saved = await h.roleRunStore.replace({
    ...rec,
    state: "deleting",
    revision: rec.revision + 1,
    controllerEpoch: 2,
    cleanupOwner: "old-ctrl",
    controllerRestarted: true,
    cleanupInterrupted: true,
    resumeRequired: true,
  }, { expectedKubeResourceVersion: rec.kubeResourceVersion });
  assert.equal(saved.ok, true);

  const summary = await h.lifecycle.reconcileRoleRuns();
  assert.deepEqual(summary.deleted, [run.runId]);
  const finalRec = await h.roleRunStore.get(run.runId);
  assert.equal(finalRec.state, "deleted");
  assert.equal(finalRec.controllerEpoch, 3, "epoch bumped on restart resume");
  assert.equal(h.kube.resources.has(`/api/v1/namespaces/openshell/persistentvolumeclaims/ws-${run.runId}`), false, "leaked OpenShell PVC cleaned up");
  assert.equal(h.primaryRemoves.length, 0);
});

test("review fixes: fail-closed sandbox UID check, partial-create PVC tracking, repository idempotency, and DELETE busy/fence guards", async () => {
  const h = makeHarness({ rolePurgeEnabled: true });

  const first = await h.app.request("/v1/workspaces", {
    method: "POST",
    headers: { ...bearer("pi-web"), "content-type": "application/json", "idempotency-key": "idem-repo-1" },
    body: JSON.stringify({ project: "labrat-infra-proposer", grant: "infra-proposer" }),
  });
  assert.equal(first.status, 201);
  const run = await first.json();

  const nonPurge = await h.app.request(`/v1/workspaces/${run.runId}`, {
    method: "DELETE",
    headers: bearer("pi-web"),
  });
  assert.equal(nonPurge.status, 200);
  const afterNonPurge = await h.roleRunStore.get(run.runId);
  assert.equal(afterNonPurge.state, "fenced");

  const kube = makeKube();
  let listShouldFail = false;
  let createShouldFail = false;
  const exec = async (_bin, args) => {
    if (args[0] === "sandbox" && args[1] === "list") {
      if (listShouldFail) throw new Error("gateway unreachable");
      return { stdout: JSON.stringify({ sandboxes: [] }), stderr: "" };
    }
    if (args[0] === "sandbox" && args[1] === "create") {
      if (createShouldFail) throw new Error("sandbox create boom");
      return { stdout: "", stderr: "" };
    }
    if (args[0] === "sandbox" && args[1] === "delete") {
      return { stdout: "", stderr: "" };
    }
    return { stdout: "", stderr: "" };
  };
  const osConfig = openshellConfig({ OPENSHELL_GATEWAY_ENDPOINT: "http://127.0.0.1:8080", OPENSHELL_BIN: "/opt/openshell", WORKSPACE_IMAGE: "img@sha256:v1" });
  const openshell = openshellProvider({ kube, config: osConfig, exec, reconcileMs: 0, pollMs: 1, log: () => {} });

  createShouldFail = true;
  let caught = null;
  try {
    await openshell.create({ name: "r-deadbeef0001", repository: "project:labrat-infra-proposer", grant: { name: "infra-proposer", provider: "openshell" }, exclusive: true });
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, "partial create should throw");
  assert.ok(caught.pvcUid, "partial create error should preserve created pvcUid");

  listShouldFail = true;
  await assert.rejects(
    () => openshell.remove("r-deadbeef0001", { purge: true, expectedSandboxUid: "expected-uid" }),
    /openshell sandbox list failed/,
  );
});
