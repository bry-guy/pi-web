import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Hono } from "hono";
import { inboxSignature, workModel } from "../public/js/sidebar-model.js";
import { createPrimeRunnerClient, registerPrimeRunnerRoutes } from "../server/prime-runner-client.js";
import { register as registerDiagnostics } from "../server/routes/diagnostics.js";
import { createTodos, register as registerInbox } from "../server/routes/inbox.js";
import { createMemRunner, createMemSyncer, ensureMemSyncConfig, memInstalled, register as registerMem } from "../server/routes/mem.js";

const put = body => ({ method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

test("to dos persist with a snapshot, tell other browsers, and clear", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-todos-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const events = [];
  const options = { file: () => path.join(dir, "todos.json"), hub: { emit: (_id, type, data) => events.push([type, data.todos.length]) } };
  const api = new Hono();
  registerInbox(api, { todos: createTodos(options) });
  await api.request("/inbox/todos/rs-1", put({ kind: "remote", title: "primes", device: "mac", project: "primes", extra: "dropped" }));
  await api.request("/inbox/todos/rs-1", put({ kind: "remote", title: "primes 2", device: "mac" }));
  const [saved, ...rest] = createTodos(options).list();
  assert.equal(rest.length, 0, "flagging twice keeps one entry");
  assert.equal(saved.title, "primes 2");
  assert.equal(saved.extra, undefined);
  assert.equal((await api.request("/inbox/todos/a%20b", put({}))).status, 400);
  assert.deepEqual((await (await api.request("/inbox/todos/rs-1", { method: "DELETE" })).json()).todos, []);
  assert.deepEqual(events, [["inbox_todos", 1], ["inbox_todos", 1], ["inbox_todos", 0]]);
});

test("the Inbox lists to dos, asks and waiting sessions once each", () => {
  const ask = { ask_id: "ask_1", prime: "secretary", subject: "dx", prompt: "Merge?", target: { session_id: "s-ask" } };
  const gate = { ask_id: "ask_2", prime: "labrat", kind: "workflow_gate", subject: "Restart", prompt: "Restart it?", target: {} };
  const state = {
    remoteSessions: [
      { id: "s-ask", title: "dx", device: "mac" },
      { id: "s-wait", title: "games", device: "mac", waitingDialog: "Which one?" },
      { id: "s-todo", title: "primes", device: "mac" },
      { id: "s-quiet", title: "quiet", device: "mac" },
    ],
    primes: [{ name: "labrat", pendingApprovals: 1 }],
    primeAsks: [ask, gate],
    todos: [{ id: "s-todo", kind: "remote", title: "primes", device: "mac" }, { id: "s-gone", kind: "remote", title: "asleep", device: "mac" }],
  };
  const inbox = workModel(state).needsYou;
  assert.deepEqual(inbox.map(item => item.id).sort(), ["ask:ask_2", "s-ask", "s-gone", "s-todo", "s-wait"]);
  assert.equal(inbox.find(item => item.id === "s-gone").closed, true, "a to do outlives its machine going offline");
  const dismissed = Object.fromEntries(inbox.filter(inboxSignature).map(item => [item.id, inboxSignature(item)]));
  assert.deepEqual(workModel({ ...state, dismissed }).needsYou.map(item => item.id).sort(), ["s-gone", "s-todo"]);
  const askedAgain = state.remoteSessions.map(r => r.id === "s-wait" ? { ...r, waitingDialog: "And now?" } : r);
  assert.ok(workModel({ ...state, dismissed, remoteSessions: askedAgain }).needsYou.some(item => item.id === "s-wait"), "a new question shows again");
});

test("asks are proxied with checked filters and always decided as the UI", async () => {
  const calls = [];
  const primeRunner = createPrimeRunnerClient({ baseUrl: "http://runner", fetchImpl: async (url, init) => {
    calls.push([init.method, url, init.body && JSON.parse(init.body)]);
    return Response.json({ asks: [{ ask_id: "ask_1" }] });
  } });
  const api = new Hono();
  registerPrimeRunnerRoutes(api, { primeRunner });
  assert.equal((await (await api.request("/prime-runner/asks?status=all&includeShadow=1&limit=9999&prime=Bad%20Name")).json()).asks.length, 1);
  await api.request("/prime-runner/asks/ask_1/decide", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ choice: "approve", by: "secretary" }) });
  assert.deepEqual(calls, [
    ["GET", "http://runner/v1/asks?status=all&includeShadow=1", undefined],
    ["POST", "http://runner/v1/asks/ask_1/decide", { choice: "approve", by: "ui" }],
  ]);
});

test("mem passes queries as text, never flags, and reports when it is missing", async () => {
  const calls = [];
  const api = new Hono();
  registerMem(api, { mem: { run: async args => { calls.push(args); return { available: true, data: [] }; } } });
  await api.request("/mem/search?q=--home%3D%2Fetc&repo=--home");
  assert.deepEqual(calls[0], ["search", "--mode", "fts", "--limit", "20", "--json", "--", "--home=/etc"]);
  assert.equal((await api.request("/mem/briefs/--home")).status, 400);
  assert.equal((await api.request("/mem/turns/--home")).status, 400);
  assert.equal(calls.length, 1);
  const missing = createMemRunner({ bin: () => "/nonexistent/mem" });
  assert.deepEqual(await missing.run(["brief"]), { available: false, data: null });
  assert.equal(memInstalled("mem", "/nonexistent"), false);
  assert.equal(memInstalled(process.execPath), true);
});

test("diagnostics reports each service on its own, so one failure hides nothing", async () => {
  const api = new Hono();
  registerDiagnostics(api, {
    remoteSessions: { listMachines: () => [{ device: "tau" }], list: () => [{ device: "tau" }, { device: "macbookpro" }] },
    remote: { inventory: async () => { throw new Error("workspaced unavailable"); } },
    relayUrl: () => "http://relay", fetchImpl: async () => Response.json({ ok: true, hosts: 2, queued: 1 }), hasMem: () => false,
  });
  const { services } = await (await api.request("/diagnostics")).json();
  assert.deepEqual(services.map(({ name, state, status }) => [name, state, status]), [
    ["pi-sync", "warn", "macbookpro host offline"],
    ["Switchboard", "warn", "1 message queued"],
    ["Workers", "error", "Unreachable"],
    ["prime-runner", "off", "Not configured"],
    ["mem", "off", "Not on this server"],
  ]);
});

test("mem syncer writes read-only pull config, warns without S3 creds, and tracks pull status", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-mem-sync-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const missingCreds = createMemSyncer({
    env: { MEM_HOME: dir, PI_WEB_MEM_S3_ENDPOINT: "http://garage:3900", PI_WEB_MEM_S3_BUCKETS: "mem-shared" },
    hasMem: () => true,
  });
  assert.equal(missingCreds.status().state, "warn");
  assert.equal(missingCreds.status().status, "Needs S3 secret");

  const runs = [];
  const syncer = createMemSyncer({
    env: {
      MEM_HOME: dir,
      PI_WEB_MEM_S3_ENDPOINT: "http://garage:3900",
      PI_WEB_MEM_S3_REGION: "garage",
      PI_WEB_MEM_S3_BUCKETS: "mem-shared",
      PI_WEB_MEM_HOST: "pi-web",
      MEM_S3_ACCESS_KEY_ID: "ak-test",
      MEM_S3_SECRET_ACCESS_KEY: "sk-test",
    },
    hasMem: () => true,
    mem: { run: async args => { runs.push(args); return { available: true, data: { pulled: 3 } }; } },
    log: () => {},
  });
  assert.equal(ensureMemSyncConfig(syncer.config), true);
  const res = await syncer.pullOnce();
  assert.equal(res.ok, true);
  assert.deepEqual(runs, [["sync", "pull", "--json"]]);
  const written = JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8"));
  assert.deepEqual(written.sync, { host: "pi-web", endpoint: "http://garage:3900", region: "garage", pull: ["mem-shared"] });
  assert.equal(syncer.status().state, "ok");
  assert.equal(syncer.status().status, "Synced");
});
