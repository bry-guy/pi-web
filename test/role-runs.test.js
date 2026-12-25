import assert from "node:assert/strict";
import { test } from "node:test";
import { Hono } from "hono";
import { EventHub } from "../server/events.js";
import { createRemoteWorkspaces, registerRemoteRoutes } from "../server/remote-workspaces.js";
import { createRoleRuns, roleEntries } from "../server/role-runs.js";

const GRANTS = [
  { name: "default" },
  { name: "labrat", role: null, provider: "openshell", repos: ["project:labrat"] },
  { name: "infra-proposer", role: "infra/infra-proposer", provider: "openshell", repos: ["project:homelab-infra-proposer", "project:labrat-infra-proposer"], description: "PRs", providers: ["gh"], egress: [] },
  { name: "infra-operator", role: "infra/infra-operator", provider: "openshell", repos: ["project:homelab-infra-operator"], egress: [{ host: "k8s", port: 443, access: "read-only" }] },
];
const until = async check => { for (let i = 0; i < 200 && !check(); i++) await new Promise(r => setTimeout(r, 5)); };

function service({ workers = [], wakes = [], failModel = false, coldSessions = 0 } = {}) {
  const calls = [];
  const json = (body, status = 200) => Response.json(body, { status });
  return {
    calls,
    paths: () => calls.map(([method, path]) => `${method} ${path}`),
    async call(path, init = {}) {
      const body = init.body ? JSON.parse(init.body) : null;
      calls.push([init.method || "GET", path, body]);
      if (path === "/workspaces" && init.method === "POST") { workers.push({ name: body.project, repository: `project:${body.project}`, grant: body.grant, provider: "openshell", state: "starting" }); return json({ name: body.project }, 201); }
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
});

test("a first run creates the worker under the role's grant, waits for it, then sends the task", async () => {
  const svc = service({ wakes: [{ error: "workspace_starting" }], coldSessions: 1 });
  const { runs, sessions } = runner(svc);
  const run = await runs.begin({ project: "homelab", role: "infra/infra-proposer", task: " Fix DNS\nplease ", model: "anthropic/x", grant: "default" });
  assert.equal(run.state, "starting");
  await until(() => run.state !== "starting");
  assert.equal(run.state, "started");
  assert.deepEqual(svc.calls[0], ["POST", "/workspaces", { project: "homelab-infra-proposer", grant: "infra-proposer" }], "the browser can't choose the grant");
  const created = svc.calls.filter(([, path]) => path.endsWith("/sessions")).at(-1);
  assert.equal(created[1], "/workspaces/homelab-infra-proposer/api/projects/pp-homelab-infra-proposer/sessions");
  assert.deepEqual(created[2], { name: "infra-proposer: Fix DNS", agent: "infra/infra-proposer", kind: "run" });
  assert.deepEqual(svc.calls.slice(-2).map(([, path, body]) => [path.split("/").pop(), body]), [["model", { model: "anthropic/x" }], ["message", { text: "Fix DNS\nplease" }]]);
  assert.deepEqual(sessions, [["homelab-infra-proposer", run.projectId, run.sessionId]]);
});

test("runs started together share one worker, and an existing one is reused", async () => {
  const svc = service();
  const { runs } = runner(svc);
  const both = await Promise.all(["a", "b"].map(task => runs.begin({ project: "homelab", role: "infra/infra-proposer", task })));
  await until(() => both.every(run => run.state === "started"));
  const again = await runs.begin({ project: "homelab", role: "infra/infra-proposer", task: "c" });
  await until(() => again.state === "started");
  assert.equal(svc.paths().filter(p => p === "POST /workspaces").length, 1);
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
