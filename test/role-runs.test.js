import assert from "node:assert/strict";
import { test } from "node:test";
import { Hono } from "hono";
import { EventHub } from "../server/events.js";
import { createRemoteWorkspaces, registerRemoteRoutes } from "../server/remote-workspaces.js";
import { createRoleRuns, registerRoleRoutes, roleEntries, roleGrantDigest } from "../server/role-runs.js";

const GRANTS = [
  { name: "default" },
  { name: "labrat", role: null, provider: "openshell", repos: ["project:labrat"] },
  { name: "infra-proposer", role: "infra/infra-proposer", provider: "openshell", repos: ["project:homelab-infra-proposer", "project:labrat-infra-proposer"], description: "PRs", providers: ["gh"], egress: [] },
  { name: "infra-operator", role: "infra/infra-operator", provider: "openshell", repos: ["project:homelab-infra-operator"], egress: [{ host: "k8s", port: 443, access: "read-only" }] },
];
const until = async check => { for (let i = 0; i < 200 && !check(); i++) await new Promise(r => setTimeout(r, 5)); };
const handleFor = (body, n) => {
  const id = `r-${String(n).padStart(12, "0")}`;
  return { name: id, runId: id, projectId: `pp-run-${n}`, sandboxUid: `sb-${n}`, pvcUid: `pvc-${n}` };
};

function service({ workers = [], wakes = [], failModel = false, coldSessions = 0, handles = null } = {}) {
  const calls = [];
  let created = 0;
  const json = (body, status = 200) => Response.json(body, { status });
  return {
    calls,
    paths: () => calls.map(([method, path]) => `${method} ${path}`),
    async call(path, init = {}) {
      const body = init.body ? JSON.parse(init.body) : null;
      calls.push([init.method || "GET", path, body]);
      if (path === "/workspaces" && init.method === "POST") {
        const handle = handles ? handles(body, ++created) : { name: body.project };
        if (handle?.name) workers.push({ name: handle.name, repository: `project:${body.project}`, grant: body.grant, provider: "openshell", state: "starting" });
        return json(handle, 201);
      }
      if (path.endsWith("/wake")) return wakes.length ? json(wakes.shift(), 503) : json({ ok: true });
      if (path.endsWith("/models")) return json({ models: [{ id: "anthropic/x" }] });
      if (/\/projects\/[^/]+\/sessions$/.test(path)) return coldSessions-- > 0 ? json({ error: "no_such_project" }, 404) : json({ id: `s${calls.length}` });
      if (path.endsWith("/model")) return failModel ? json({ error: "model_unavailable" }, 400) : json({ ok: true });
      if (path.endsWith("/message")) return json({ ok: true }, 202);
      return json({ error: "unexpected" }, 500);
    },
    list: async () => workers,
  };
}
function runner(svc, extra = {}) {
  const sessions = [];
  const runs = createRoleRuns({ call: svc.call, list: svc.list, grants: async () => GRANTS, workerPath: (name, rest) => `/workspaces/${name}/api${rest}`, pushModelAuth: async () => {}, onSession: (...a) => sessions.push(a), pollMs: 1, log: () => {}, ...extra });
  return { runs, sessions };
}

test("roles come from role grants, and a worker counts only under its own grant", () => {
  const entries = roleEntries(GRANTS, [
    { name: "homelab", repository: "project:homelab", grant: "default", state: "running" },
    { name: "homelab-infra-operator", repository: "project:homelab-infra-operator", grant: "infra-operator", provider: "openshell", state: "sleeping" },
    { name: "labrat-infra-proposer", repository: "project:labrat-infra-proposer", grant: "default", state: "running" },
  ]);
  assert.deepEqual(entries.map(e => [e.id, e.workspace, e.state]), [
    ["homelab/infra-operator", "homelab-infra-operator", "sleeping"],
    ["homelab/infra-proposer", null, "none"],
    ["labrat/infra-proposer", null, "conflict"],
  ]);
  assert.equal(entries[0].repository, "project:homelab-infra-operator");
  assert.equal(entries[0].digest, roleGrantDigest(GRANTS[3]));
  assert.match(entries[0].digest, /^[a-f0-9]{64}$/);
});

test("primes keep their persistent per-prime identity and are never role runs", async () => {
  const primeGrant = { name: "labrat", provider: "openshell", repos: ["project:labrat"], memory: true, description: "Prime labrat" };
  const primeWorker = { name: "labrat", repository: "project:labrat", grant: "labrat", provider: "openshell", state: "running" };
  assert.deepEqual(roleEntries([primeGrant], [primeWorker]), []);
  const svc = service({ workers: [primeWorker] });
  const run = await runner(svc).runs.begin({ project: "homelab", role: "infra/infra-proposer", task: "check" });
  await until(() => run.state !== "starting");
  assert.equal(run.state, "started");
  assert.deepEqual(svc.calls[0], ["POST", "/workspaces", { project: "homelab-infra-proposer", grant: "infra-proposer" }]);
  assert.equal(svc.paths().some(path => path.includes("/workspaces/labrat")), false, "prime storage is never touched");
});

test("a first run creates the worker under the role's grant, waits for it, then sends the task", async () => {
  const svc = service({ wakes: [{ error: "workspace_starting" }], coldSessions: 1 });
  const { runs, sessions } = runner(svc);
  const run = await runs.begin({ project: "homelab", role: "infra/infra-proposer", task: " Fix DNS\nplease ", model: "anthropic/x", grant: "default", owner: "forged", caller: "forged" });
  assert.equal(run.state, "starting");
  assert.equal(run.owner, "pi-web");
  assert.equal(run.caller, "pi-web");
  assert.equal(run.project, "homelab");
  assert.equal(run.role, "homelab/infra-proposer");
  assert.equal(run.roleId, "infra/infra-proposer");
  assert.equal(run.grant, "infra-proposer");
  assert.equal(run.repository, "project:homelab-infra-proposer");
  assert.equal(run.pinnedDigest, run.digest);
  assert.match(run.digest, /^[a-f0-9]{64}$/);
  assert.match(run.id, /^r-[a-z0-9]{12}$/);
  assert.equal(run.runId, run.id);
  await until(() => run.state !== "starting");
  assert.equal(run.state, "started");
  assert.equal(run.name, "homelab-infra-proposer");
  assert.equal(run.workspace, "homelab-infra-proposer");
  assert.deepEqual(svc.calls[0], ["POST", "/workspaces", { project: "homelab-infra-proposer", grant: "infra-proposer" }], "the browser can't choose the grant or owner");
  const created = svc.calls.filter(([, path]) => path.endsWith("/sessions")).at(-1);
  assert.equal(created[1], "/workspaces/homelab-infra-proposer/api/projects/pp-homelab-infra-proposer/sessions");
  assert.deepEqual(created[2], { name: "infra-proposer: Fix DNS", agent: "infra/infra-proposer", kind: "run" });
  assert.deepEqual(svc.calls.slice(-2).map(([, path, body]) => [path.split("/").pop(), body]), [["model", { model: "anthropic/x" }], ["message", { text: "Fix DNS\nplease" }]]);
  assert.deepEqual(sessions, [["homelab-infra-proposer", run.projectId, run.sessionId]]);
});

test("concurrent first runs of one project+role get distinct run IDs and separate workspaces", async () => {
  const svc = service({ handles: handleFor });
  const { runs } = runner(svc);
  const both = await Promise.all(["a", "b"].map(task => runs.begin({ project: "homelab", role: "infra/infra-proposer", task })));
  await until(() => both.every(run => run.state === "started"));
  const third = await runs.begin({ project: "homelab", role: "infra/infra-proposer", task: "c" });
  await until(() => third.state === "started");
  const all = [...both, third];
  assert.equal(new Set(all.map(run => run.id)).size, 3);
  assert.equal(new Set(all.map(run => run.runId)).size, 3);
  assert.equal(new Set(all.map(run => run.workspace)).size, 3);
  assert.deepEqual(all.map(run => run.workspace).sort(), ["r-000000000001", "r-000000000002", "r-000000000003"]);
  assert.ok(all.every(run => run.runId === run.workspace && run.runId === run.name));
  assert.ok(all.every(run => run.state === "started" && /^r-[a-z0-9]{12}$/.test(run.id)));
  assert.equal(svc.paths().filter(p => p === "POST /workspaces").length, 3, "an existing project/grant worker is never reused");
  for (const run of all) {
    assert.ok(svc.paths().includes(`POST /workspaces/${run.workspace}/wake`));
    assert.ok(svc.paths().includes(`POST /workspaces/${run.workspace}/api/projects/${run.projectId}/sessions`));
    assert.equal(run.sandboxUid.startsWith("sb-"), true);
    assert.equal(run.pvcUid.startsWith("pvc-"), true);
  }
});

test("returned handles are preserved and bound to the caller, project, grant, and pinned digest", async () => {
  const svc = service({
    handles: () => ({ name: "r-abcdef012345", runId: "r-0123456789ab", projectId: "pp-run-custom", sandboxUid: "sb-123", pvcUid: "pvc-456", owner: "pi-web", grant: "infra-proposer", role: "infra/infra-proposer" }),
  });
  const { runs } = runner(svc);
  const run = await runs.begin({ project: "homelab", role: "infra/infra-proposer", task: "a", owner: "forged", caller: "forged", grant: "default" });
  await until(() => run.state !== "starting");
  assert.equal(run.state, "started");
  assert.equal(run.name, "r-abcdef012345");
  assert.equal(run.workspace, "r-abcdef012345");
  assert.equal(run.runId, "r-0123456789ab");
  assert.match(run.id, /^r-[a-z0-9]{12}$/);
  assert.notEqual(run.id, run.runId);
  assert.equal(runs.get(run.id), run);
  assert.equal(runs.get(run.runId), run);
  assert.equal(runs.get(run.id, { caller: "mac" }), null);
  assert.equal(run.sandboxUid, "sb-123");
  assert.equal(run.pvcUid, "pvc-456");
  assert.equal(run.volumeUid, "pvc-456");
  assert.equal(run.projectId, "pp-run-custom");
  assert.equal(run.owner, "pi-web");
  assert.equal(run.caller, "pi-web");
  assert.equal(run.project, "homelab");
  assert.equal(run.grant, "infra-proposer");
  assert.equal(run.pinnedDigest, run.digest);
  const sessionCall = svc.calls.find(([, path]) => path.endsWith("/sessions"));
  assert.equal(sessionCall[1], "/workspaces/r-abcdef012345/api/projects/pp-run-custom/sessions");

  const pinnedSvc = service({ handles: () => ({ name: "r-fedcba987654", runId: "r-fedcba987654", pinnedDigest: "sha256:pinned" }) });
  const pinned = await runner(pinnedSvc).runs.begin({ project: "homelab", role: "infra/infra-proposer", task: "a" });
  await until(() => pinned.state !== "starting");
  assert.equal(pinned.state, "started");
  assert.equal(pinned.digest, "sha256:pinned");
  assert.equal(pinned.pinnedDigest, "sha256:pinned");
});

test("current { name } responses work, but omitted or foreign-bound handles fail closed", async () => {
  const current = runner(service());
  const run = await current.runs.begin({ project: "homelab", role: "infra/infra-proposer", task: "a" });
  await until(() => run.state !== "starting");
  assert.equal(run.state, "started");
  assert.equal(run.workspace, "homelab-infra-proposer");
  assert.equal(run.name, "homelab-infra-proposer");
  assert.match(run.runId, /^r-[a-z0-9]{12}$/);
  assert.equal(run.runId, run.id);
  assert.equal(run.sandboxUid, null);
  assert.equal(run.pvcUid, null);

  const missingSvc = service({ handles: () => ({ ok: true }) });
  const missing = await runner(missingSvc).runs.begin({ project: "homelab", role: "infra/infra-proposer", task: "a" });
  await until(() => missing.state !== "starting");
  assert.equal(missing.state, "error");
  assert.match(missing.message, /workspace handle/i);
  assert.deepEqual(missingSvc.paths(), ["POST /workspaces"], "nothing is woken or created without a returned handle");

  const foreignSvc = service({ handles: () => ({ name: "r-aaaaaaaaaaaa", runId: "r-aaaaaaaaaaaa", owner: "prime-runner" }) });
  const foreign = await runner(foreignSvc).runs.begin({ project: "homelab", role: "infra/infra-proposer", task: "a" });
  await until(() => foreign.state !== "starting");
  assert.equal(foreign.state, "error");
  assert.match(foreign.message, /another caller/i);
  assert.equal(foreignSvc.paths().some(path => path.endsWith("/wake") || path.endsWith("/sessions")), false);
});

test("a run that can't start says why, and never sends the task to the wrong model", async () => {
  const dead = runner(service({ wakes: [{ error: "workspace_failed", message: "Out of memory." }] }));
  const run = await dead.runs.begin({ project: "homelab", role: "infra/infra-proposer", task: "a" });
  await until(() => run.state === "error");
  assert.match(run.message, /Out of memory/);

  const svc = service({ failModel: true });
  const wrong = await runner(svc).runs.begin({ project: "homelab", role: "infra/infra-proposer", task: "a", model: "x/y" });
  await until(() => wrong.state === "error");
  assert.match(wrong.message, /x\/y/);
  assert.equal(svc.paths().some(p => p.endsWith("/message")), false);

  const { runs } = runner(service({ workers: [{ name: "w", repository: "project:homelab-infra-operator", grant: "default" }] }));
  await assert.rejects(runs.begin({ project: "homelab", role: "infra/infra-operator", task: "a" }), { status: 409 });
  await assert.rejects(runs.begin({ project: "castaway", role: "infra/infra-operator", task: "a" }), { status: 404 });
  await assert.rejects(runs.begin({ project: "homelab", role: "infra/infra-operator", task: " " }), { status: 400 });
});

test("a follow-up resumes only the same run and session for its owner", async () => {
  const svc = service({ handles: handleFor });
  const store = new Map();
  const { runs } = runner(svc, { caller: "pi-web", store });
  const run = await runs.begin({ project: "homelab", role: "infra/infra-proposer", task: "first", model: "anthropic/x" });
  await until(() => run.state === "started");
  const before = svc.calls.length;
  const resumed = await runs.followUp({ runId: run.id, task: " second ", model: "anthropic/y" });
  assert.equal(resumed, run);
  assert.equal(run.state, "started");
  const added = svc.calls.slice(before);
  assert.deepEqual(added.map(([method, path]) => `${method} ${path}`), [
    `POST /workspaces/${run.workspace}/api/sessions/${run.sessionId}/model`,
    `POST /workspaces/${run.workspace}/api/sessions/${run.sessionId}/message`,
  ]);
  assert.deepEqual(added.map(([, , body]) => body), [{ model: "anthropic/y" }, { text: "second" }]);
  assert.equal(added.some(([, path]) => path === "/workspaces" || path.endsWith("/sessions")), false, "no new worker or session");

  const callsAfterResume = svc.calls.length;
  await assert.rejects(runs.followUp({ runId: run.id, task: "x" }, { caller: "mac" }), { status: 403, code: "role_run_forbidden" });
  const mac = runner(svc, { caller: "mac", store }).runs;
  await assert.rejects(mac.followUp({ runId: run.id, task: "x" }), { status: 403, code: "role_run_forbidden" });
  await assert.rejects(mac.followUp({ runId: run.runId, task: "x" }), { status: 403, code: "role_run_forbidden" });
  await assert.rejects(runs.followUp({ runId: "r-ffffffffffff", task: "x" }), { status: 404, code: "no_such_run" });
  await assert.rejects(runs.followUp({ runId: run.id, task: " " }), { status: 400, code: "invalid_task" });
  assert.equal(svc.calls.length, callsAfterResume, "refused follow-ups make no worker calls");
});

test("a follow-up is refused for fenced, failed, or grant-changed runs", async () => {
  const failedSvc = service({ wakes: [{ error: "workspace_failed", message: "boom" }] });
  const failedRunner = runner(failedSvc);
  const failedRun = await failedRunner.runs.begin({ project: "homelab", role: "infra/infra-proposer", task: "a" });
  await until(() => failedRun.state === "error");
  const callsAfterFail = failedSvc.calls.length;
  await assert.rejects(failedRunner.runs.followUp({ runId: failedRun.id, task: "again" }), { status: 409, code: "role_run_not_active" });
  assert.equal(failedSvc.calls.length, callsAfterFail);

  const grants = GRANTS.map(grant => ({ ...grant }));
  const svc = service();
  const { runs } = runner(svc, { grants: async () => grants });
  const run = await runs.begin({ project: "homelab", role: "infra/infra-proposer", task: "first" });
  await until(() => run.state === "started");
  const before = svc.calls.length;
  for (const state of ["fenced", "deleting", "deleted", "expired", "error"]) {
    run.state = state;
    await assert.rejects(runs.followUp({ runId: run.id, task: "again" }), { status: 409, code: "role_run_not_active" });
  }
  run.state = "started";
  run.fenced = true;
  await assert.rejects(runs.followUp({ runId: run.id, task: "again" }), { status: 409, code: "role_run_not_active" });
  run.fenced = false;
  assert.equal(svc.calls.length, before, "fenced and expired refusals make no worker calls");

  grants.splice(0, grants.length, ...grants.map(grant => grant.name === "infra-proposer" ? { ...grant, description: "changed access" } : grant));
  await assert.rejects(runs.followUp({ runId: run.id, task: "again" }), { status: 409, code: "role_grant_changed" });
  grants.splice(0, grants.length, ...grants.filter(grant => grant.name !== "infra-proposer"));
  await assert.rejects(runs.followUp({ runId: run.id, task: "again" }), { status: 409, code: "role_grant_changed" });
  assert.equal(svc.calls.filter(([, path]) => path.endsWith("/message")).length, 1, "refused follow-ups never send a message");
});

test("the follow-up route resumes the run by id and reports refusals", async () => {
  const svc = service();
  const { runs } = runner(svc);
  const run = await runs.begin({ project: "homelab", role: "infra/infra-proposer", task: "first" });
  await until(() => run.state === "started");
  const api = new Hono();
  registerRoleRoutes(api, runs);
  const before = svc.calls.length;
  const ok = await api.request(`/roles/runs/${run.id}/follow-up`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ task: "again" }) });
  assert.equal(ok.status, 202);
  assert.equal((await ok.json()).run.sessionId, run.sessionId);
  assert.deepEqual(svc.calls.slice(before).map(([, path]) => path), [`/workspaces/${run.workspace}/api/sessions/${run.sessionId}/message`]);
  const missing = await api.request("/roles/runs/r-ffffffffffff/follow-up", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ task: "again" }) });
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).error, "no_such_run");
});

test("a role's models are web's Claude ones until its worker has answered, then the worker's", async () => {
  const workers = [];
  const svc = service({ workers });
  const { runs } = runner(svc, { webModels: async () => [{ id: "anthropic/web", provider: "anthropic" }, { id: "openai/web", provider: "openai" }] });
  const ids = async () => (await runs.models("homelab", "infra/infra-operator")).map(m => m.id);
  assert.deepEqual(await ids(), ["anthropic/web"]);
  const worker = { name: "w", repository: "project:homelab-infra-operator", grant: "infra-operator", provider: "openshell", state: "running" };
  workers.push(worker);
  assert.deepEqual(await ids(), ["anthropic/x"]);
  worker.state = "sleeping";
  assert.deepEqual(await ids(), ["anthropic/x"]);
  assert.deepEqual(svc.paths(), ["GET /workspaces/w/api/models"], "a sleeping worker is never asked");
});

test("listing roles and models never wakes or creates a worker", async () => {
  const requests = [];
  const remote = createRemoteWorkspaces({ url: "http://w", hub: new EventHub(), modelAuthSyncMs: 0, fetchImpl: async (url, init = {}) => {
    const path = new URL(url).pathname;
    requests.push(`${init.method || "GET"} ${path}`);
    if (path === "/v1/grants") return Response.json({ grants: GRANTS });
    if (path === "/v1/workspaces") return Response.json({ workspaces: [{ name: "homelab-infra-operator", repository: "project:homelab-infra-operator", grant: "infra-operator", provider: "openshell", state: "sleeping" }] });
    return Response.json({}, { status: 500 });
  } });
  try {
    const state = await remote.refresh();
    assert.equal(state.roles.length, 3);
    const api = new Hono();
    registerRemoteRoutes(api, remote);
    const models = await api.request("/roles/models?project=homelab&role=infra/infra-operator");
    assert.deepEqual(await models.json(), { models: [] });
    assert.ok(requests.every(r => ["GET /v1/grants", "GET /v1/workspaces"].includes(r)), requests.join(", "));
  } finally { remote.stop(); }
});
