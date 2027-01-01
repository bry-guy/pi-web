import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createWorkspaced } from "../workspaced/index.js";
import { createCallers } from "../workspaced/callers.js";
import { parseGrants } from "../workspaced/grants.js";

const tokens = {
  "pi-web": "pi-web-token-".padEnd(40, "a"),
  "prime-runner": "prime-runner-token-".padEnd(44, "b"),
  mac: "mac-token-".padEnd(36, "c"),
  tau: "tau-token-".padEnd(36, "d"),
};

function callersDir(entries = tokens) {
  const dir = mkdtempSync(path.join(tmpdir(), "callers-"));
  for (const [name, token] of Object.entries(entries)) writeFileSync(path.join(dir, name), token);
  return dir;
}

function makeGrants() {
  return parseGrants(JSON.stringify({
    default: { anyProject: true },
    "infra-proposer": { repos: ["project:labrat-infra-proposer", "project:homelab-infra-proposer"], role: "infra/infra-proposer", provider: "openshell", egress: [] },
    "infra-secret": { repos: ["project:labrat-infra-secret"], role: "infra/infra-secret", provider: "openshell", egress: [] },
    labrat: { repos: ["project:labrat"], provider: "openshell", egress: [], memory: true },
  }));
}

function setup({ dir = callersDir(), token = undefined, auth = "token", workspaces = null, log = () => {} } = {}) {
  const grants = makeGrants();
  const primes = {
    get: () => ({
      primes: {
        labrat: { name: "labrat", roles: ["infra/infra-proposer"], grant: "labrat" },
        secretary: { name: "secretary", roles: [], grant: "secretary" },
      },
      grants: { labrat: grants.labrat },
    }),
  };
  const roleGrants = () => ({ "infra-proposer": grants["infra-proposer"], "infra-secret": grants["infra-secret"] });
  const primeGrants = () => ({ labrat: grants.labrat });
  const list = workspaces || [
    { name: "labrat", provider: "openshell", grant: "labrat", repository: "project:labrat", state: "running" },
    { name: "labrat-infra-proposer", provider: "openshell", grant: "infra-proposer", repository: "project:labrat-infra-proposer", state: "running" },
    { name: "labrat-infra-secret", provider: "openshell", grant: "infra-secret", repository: "project:labrat-infra-secret", state: "running" },
    { name: "homelab-infra-proposer", provider: "openshell", grant: "infra-proposer", repository: "project:homelab-infra-proposer", state: "running" },
    { name: "chats", provider: null, grant: "default", repository: null, state: "running" },
    { name: "decoy", provider: "openshell", grant: "default", repository: "project:decoy", state: "running" },
  ];
  const calls = [];
  const provider = {
    list: async () => list,
    create: async w => { calls.push(["create", w.name, w.grant?.name]); },
    remove: async (name, opts) => { calls.push(["remove", name, opts?.purge]); },
    setGrant: async (name, grant) => { calls.push(["setGrant", name, grant.name]); },
    setPinned: async (name, pinned) => { calls.push(["setPinned", name, pinned]); },
    setModelAuth: async () => {},
    reset: async name => { calls.push(["reset", name]); },
    consolidate: async name => ({ consolidated: 1 }),
    upstream: name => `http://worker.test/${name}`,
    scale: async () => {},
  };
  const lifecycle = {
    makeRoom: async () => {},
    ensureAwake: async () => true,
    touch: () => {},
    busy: async () => false,
    info: async name => list.find(w => w.name === name) || null,
    restart: async () => {},
    sleep: async () => {},
    begin: () => {},
    end: () => {},
    lastUsedAt: () => null,
  };
  const app = createWorkspaced({
    provider, grants, primes, roleGrants, primeGrants, lifecycle, token, callersDir: dir, auth, log,
    fetchImpl: async (url, init) => { calls.push(["fetch", String(url), init.method || "GET"]); return Response.json({ ok: true }); },
  });
  return { app, calls, grants };
}

const bearer = name => ({ authorization: `Bearer ${tokens[name]}` });
const post = (name, body, headers = {}) => ({ method: "POST", headers: { ...bearer(name), "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
const put = (name, body, headers = {}) => ({ method: "PUT", headers: { ...bearer(name), "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
const del = (name, headers = {}) => ({ method: "DELETE", headers: { ...bearer(name), ...headers } });

test("each caller may read and is limited to its sandbox kinds and actions", async () => {
  const { app } = setup();
  for (const name of Object.keys(tokens)) {
    assert.equal((await app.request("/v1/workspaces", { headers: bearer(name) })).status, 200, `${name} reads`);
  }
  const denied = async (res, label) => {
    res = await res;
    assert.equal(res.status, 403, label);
    const body = await res.json();
    assert.equal(body.error, "caller_not_allowed", label);
    assert.equal(typeof body.message, "string", label);
  };
  for (const name of ["mac", "tau"]) {
    assert.equal((await app.request("/v1/workspaces/labrat-infra-proposer/wake", post(name))).status, 200, `${name} wakes role`);
    assert.equal((await app.request("/v1/workspaces/labrat-infra-proposer/api/state", { headers: bearer(name) })).status, 200, `${name} reads role api`);
    assert.equal((await app.request("/v1/workspaces", post(name, { project: "labrat-infra-proposer", grant: "infra-proposer" }))).status, 201, `${name} creates role`);
    assert.equal((await app.request("/v1/workspaces/labrat-infra-proposer", del(name))).status, 200, `${name} deletes role without purge`);
    await denied(app.request("/v1/workspaces/labrat/wake", post(name)), `${name} wakes prime`);
    await denied(app.request("/v1/workspaces", post(name, { project: "labrat", grant: "labrat" })), `${name} creates prime`);
    await denied(app.request("/v1/workspaces", post(name, { chats: true })), `${name} creates chats`);
    await denied(app.request("/v1/workspaces/labrat/consolidate", post(name, {})), `${name} consolidates`);
    await denied(app.request("/v1/workspaces/labrat-infra-proposer/reset", post(name, { confirm: "labrat-infra-proposer" })), `${name} resets`);
    await denied(app.request("/v1/workspaces/labrat-infra-proposer/pin", put(name, { pinned: true })), `${name} pins`);
    await denied(app.request("/v1/workspaces/labrat-infra-proposer/grant", put(name, { grant: "default" })), `${name} changes grant`);
    await denied(app.request("/v1/model-auth", put(name, { anthropic: { type: "apiKey", key: "x" } })), `${name} model auth`);
    assert.equal((await app.request("/v1/workspaces/labrat-infra-proposer?purge=1", del(name))).status, 200, `${name} purges a role`);
    await denied(app.request("/v1/workspaces/labrat?purge=1", del(name)), `${name} purges a prime`);
    await denied(app.request("/v1/workspaces/missing/wake", post(name)), `${name} unknown workspace`);
    await denied(app.request("/v1/nope", { headers: bearer(name) }), `${name} unknown route`);
  }
  assert.equal((await app.request("/v1/workspaces/labrat/wake", post("prime-runner"))).status, 200, "prime-runner wakes prime");
  assert.equal((await app.request("/v1/workspaces/labrat/consolidate", post("prime-runner", {}))).status, 200, "prime-runner consolidates prime");
  assert.equal((await app.request("/v1/workspaces", post("prime-runner", { project: "labrat", grant: "labrat" }))).status, 201, "prime-runner creates prime");
  assert.equal((await app.request("/v1/workspaces/labrat-infra-proposer/wake", post("prime-runner", undefined, { "x-pi-prime": "labrat" }))).status, 200, "prime-runner wakes granted role");
  assert.equal((await app.request("/v1/workspaces", post("prime-runner", { project: "labrat-infra-proposer", grant: "infra-proposer" }, { "x-pi-prime": "labrat" }))).status, 201, "prime-runner creates granted role");
  await denied(app.request("/v1/workspaces/labrat-infra-proposer/wake", post("prime-runner")), "role without prime header");
  await denied(app.request("/v1/workspaces/labrat-infra-proposer/wake", post("prime-runner", undefined, { "x-pi-prime": "secretary" })), "unlisted role");
  await denied(app.request("/v1/workspaces/labrat-infra-secret/wake", post("prime-runner", undefined, { "x-pi-prime": "labrat" })), "unlisted role grant");
  await denied(app.request("/v1/workspaces", post("prime-runner", { chats: true })), "prime-runner chats");
  await denied(app.request("/v1/workspaces", post("prime-runner", { project: "labrat-infra-secret", grant: "infra-secret" }, { "x-pi-prime": "labrat" })), "prime-runner creates unlisted role");
  assert.equal((await app.request("/v1/workspaces/labrat-infra-proposer/api/state", { headers: { ...bearer("prime-runner"), "x-pi-prime": "labrat" } })).status, 200, "prime-runner reads granted role api");
  await denied(app.request("/v1/workspaces/labrat/grant", put("prime-runner", { grant: "default" })), "prime-runner grant change");
  await denied(app.request("/v1/model-auth", put("prime-runner", { anthropic: { type: "apiKey", key: "x" } })), "prime-runner model auth");
  await denied(app.request("/v1/workspaces/labrat?purge=1", del("prime-runner")), "prime-runner purge");
  await denied(app.request("/v1/workspaces/missing/api/state", { headers: bearer("prime-runner") }), "prime-runner unknown workspace");
  await denied(app.request("/v1/workspaces/labrat-infra-proposer/api/state", post("prime-runner", undefined, { "x-pi-prime": "secretary" })), "unlisted role api");

  for (const full of ["pi-web", "legacy"]) {
    const { app: fullApp } = setup({ token: full === "legacy" ? tokens["pi-web"] : undefined, dir: full === "pi-web" ? callersDir() : "" });
    const headers = full === "legacy" ? { authorization: `Bearer ${tokens["pi-web"]}` } : bearer("pi-web");
    assert.equal((await fullApp.request("/v1/workspaces/labrat/wake", { method: "POST", headers })).status, 200, `${full} wakes prime`);
    assert.equal((await fullApp.request("/v1/model-auth", { method: "PUT", headers: { ...headers, "content-type": "application/json" }, body: "{}" })).status, 200, `${full} model auth`);
  }
  const { app: local } = setup({ auth: "network" });
  assert.equal((await local.request("/v1/workspaces/labrat/wake", { method: "POST" })).status, 200, "local full rights");
});

test("denials and token removal stop at middleware during mixed-mode rollout", async () => {
  const legacyToken = "legacy-".padEnd(40, "x");
  const roleToken = "role-".padEnd(40, "r");
  const dir = callersDir({ ...tokens, "infra-proposer": roleToken });
  const logs = [];
  const { app, calls } = setup({ dir, token: legacyToken, log: line => logs.push(line) });
  const role = "/v1/workspaces/labrat-infra-proposer/api/state";
  const headers = { ...bearer("prime-runner"), "x-pi-prime": "labrat" };
  for (const token of ["", roleToken, "unknown"]) {
    const auth = token ? { authorization: `Bearer ${token}` } : {};
    assert.equal((await app.request(role, { headers: auth })).status, 401);
  }
  assert.equal((await app.request(role, { headers: { ...headers, "x-pi-prime": "secretary" } })).status, 403);
  assert.equal((await app.request("/v1/workspaces/homelab-infra-proposer/api/state", { headers })).status, 403);
  assert.deepEqual(calls, []);
  assert.equal((await app.request(role, { headers })).status, 200);
  assert.equal(calls.length, 1);
  unlinkSync(path.join(dir, "prime-runner"));
  assert.equal((await app.request(role, { headers })).status, 401);
  assert.equal(calls.length, 1);
  assert.equal((await app.request(role, { headers: { authorization: `Bearer ${legacyToken}` } })).status, 200);
  for (const token of [...Object.values(tokens), legacyToken, roleToken]) assert.ok(!logs.join("").includes(token));
});

test("a shared legacy credential is refused even after the named file disappears", () => {
  const dir = callersDir();
  const logs = [];
  const callers = createCallers({ dir, legacyToken: tokens.mac, log: line => logs.push(line) });
  assert.equal(callers.identify(bearer("mac").authorization), null);
  unlinkSync(path.join(dir, "mac"));
  assert.equal(callers.identify(bearer("mac").authorization), null);
  assert.deepEqual(callers.identify(bearer("tau").authorization), { name: "tau" });
  assert.ok(logs.every(line => !line.includes(tokens.mac)));
});

test("a workspace whose name looks like a role but has another grant is refused", async () => {
  const { app } = setup({ workspaces: [
    { name: "labrat-infra-proposer", provider: "openshell", grant: "default", repository: "project:labrat-infra-proposer", state: "running" },
  ] });
  assert.equal((await app.request("/v1/workspaces/labrat-infra-proposer/wake", post("mac"))).status, 403);
  assert.equal((await app.request("/v1/workspaces/labrat-infra-proposer/wake", post("prime-runner", undefined, { "x-pi-prime": "labrat" }))).status, 403);
  assert.equal((await app.request("/v1/workspaces/labrat-infra-proposer/api/state", { headers: bearer("tau") })).status, 403);
});

test("a rotated caller token works without restart, and short or duplicate tokens are disabled", async () => {
  const dir = callersDir();
  const { app } = setup({ dir });
  assert.equal((await app.request("/v1/workspaces", { headers: bearer("mac") })).status, 200);
  const rotated = "mac-rotated-token-".padEnd(48, "e");
  writeFileSync(path.join(dir, "mac"), rotated);
  assert.equal((await app.request("/v1/workspaces", { headers: bearer("mac") })).status, 401);
  assert.equal((await app.request("/v1/workspaces", { headers: { authorization: `Bearer ${rotated}` } })).status, 200);

  const logs = [];
  const badDir = callersDir({
    mac: "too-short",
    tau: tokens["pi-web"],
    "pi-web": tokens["pi-web"],
    "prime-runner": tokens["prime-runner"],
  });
  const { app: badApp } = setup({ dir: badDir, log: line => logs.push(line) });
  assert.equal((await badApp.request("/v1/workspaces", { headers: bearer("mac") })).status, 401);
  assert.equal((await badApp.request("/v1/workspaces", { headers: bearer("tau") })).status, 401);
  assert.equal((await badApp.request("/v1/workspaces", { headers: bearer("pi-web") })).status, 401);
  assert.equal((await badApp.request("/v1/workspaces", { headers: bearer("prime-runner") })).status, 200);
  assert.ok(logs.some(line => line.includes("shorter than 32")));
  assert.equal(logs.filter(line => line.includes("duplicate token")).length, 2);
  assert.ok(!logs.join("\n").includes(tokens["pi-web"]));
  assert.ok(!logs.join("\n").includes("too-short"));
});

test("mutating requests and denials log one JSON line without tokens, bodies or query strings", async () => {
  const logs = [];
  const { app } = setup({ log: line => logs.push(line) });
  await app.request("/v1/workspaces", { headers: bearer("mac") });
  assert.equal(logs.length, 0, "reads are not logged");
  await app.request("/v1/workspaces/labrat-infra-proposer/wake?force=1", post("prime-runner", undefined, { "x-pi-prime": "labrat" }));
  await app.request("/v1/workspaces/labrat/wake", post("mac", { secret: "body-should-not-log" }));
  const lines = logs.filter(l => l.startsWith("{"));
  assert.equal(lines.length, 2);
  const [allowed, denied] = lines.map(l => JSON.parse(l));
  assert.deepEqual(Object.keys(allowed), ["event", "caller", "prime", "action", "workspace", "grant", "status"]);
  assert.equal(allowed.event, "workspaced.request");
  assert.equal(allowed.caller, "prime-runner");
  assert.equal(allowed.prime, "labrat");
  assert.equal(allowed.action, "wake");
  assert.equal(allowed.workspace, "labrat-infra-proposer");
  assert.equal(allowed.grant, "infra-proposer");
  assert.equal(allowed.status, 200);
  assert.equal(denied.status, 403);
  assert.equal(denied.caller, "mac");
  const all = logs.join("\n");
  for (const token of Object.values(tokens)) assert.ok(!all.includes(token));
  assert.ok(!all.includes("force=1"));
  assert.ok(!all.includes("body-should-not-log"));
});

test("tokens mounted the way Kubernetes mounts a Secret are read, and followed when rotated", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "callers-k8s-"));
  const publish = (version, token) => {
    mkdirSync(path.join(dir, version));
    writeFileSync(path.join(dir, version, "mac"), token);
    symlinkSync(version, path.join(dir, "..data_tmp"));
    renameSync(path.join(dir, "..data_tmp"), path.join(dir, "..data"));
  };
  publish("..v1", tokens.mac);
  symlinkSync(path.join("..data", "mac"), path.join(dir, "mac"));
  const callers = createCallers({ dir, log: () => {} });
  assert.equal(callers.identify(`Bearer ${tokens.mac}`)?.name, "mac");
  publish("..v2", tokens.tau);
  assert.equal(callers.identify(`Bearer ${tokens.tau}`)?.name, "mac");
  assert.equal(callers.identify(`Bearer ${tokens.mac}`), null);
});

test("caller files older than a rotation still identify old and new tokens only when valid", () => {
  const dir = callersDir();
  const callers = createCallers({ dir, log: () => {} });
  assert.equal(callers.identify(`Bearer ${tokens.mac}`).name, "mac");
  assert.equal(callers.identify("Bearer nope"), null);
});
