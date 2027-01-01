import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { createRemoteSessions } from "../server/remote-sessions.js";
import { buildApi } from "../server/routes.js";

const sessions = [
  { sessionId: "tau-sibling", device: "tau", hostId: "host-sibling" },
  { sessionId: "tau-exact", device: "tau", hostId: "host-exact" },
  { sessionId: "mac", device: "mac", hostId: "host-mac" },
];
const url = "https://auth.openai.com/codex/device";
const fakeToken = "synthetic-token-must-not-leak";
const note = { verificationUri: url, userCode: "DEMO-1234", access: fakeToken };
const waitFor = async get => {
  for (let i = 0; i < 250; i++) {
    const result = await get();
    if (result) return result;
    await sleep(10);
  }
  assert.fail("timed out waiting for sign-in state");
};
const sessionPath = id => `/sessions/${id}`;
const flowPath = id => `/auth-flows/${id}`;

async function fixture(onRelayMessage, sup = {}) {
  const calls = [];
  let live = sessions;
  const relay = createRemoteSessions({
    baseUrl: "https://relay.invalid",
    token: "synthetic-relay-key",
    fetchImpl: async (input, init) => {
      const path = new URL(input).pathname;
      if (path === "/v1/remote/sessions") return Response.json({ sessions: live });
      if (path === "/v1/remote/machines") return Response.json({ machines: [] });
      const match = path.match(/^\/v1\/remote\/sessions\/([^/]+)\/message$/);
      assert.ok(match, path);
      const id = match[1];
      const body = JSON.parse(init.body);
      calls.push({ id, body });
      return onRelayMessage(id, body);
    },
  });
  await relay.refresh();
  const app = buildApi(sup, { remoteSessions: relay });
  const get = async path => (await app.request(path)).json();
  const post = async (path, body) => app.request(path, { method: "POST", body: JSON.stringify(body) });
  const start = (id, device = "tau", hostId = sessions.find(item => item.sessionId === id)?.hostId) =>
    post(`${sessionPath(id)}/provider-login`, { providerId: "openai-codex", device, hostId });
  const view = async id => (await get(flowPath(id))).flow;
  const cancel = async id => app.request(flowPath(id), { method: "DELETE" });
  const setLive = async next => { live = next; await relay.refresh(); };
  return { app, get, post, start, view, cancel, calls, setLive };
}

test("remote /login advertises a modal without starting OAuth, then binds to the initiating session", async () => {
  let approve = false;
  let serverLogins = 0;
  let finishSettings;
  const sdk = new Promise(resolve => { finishSettings = resolve; });
  const model = { id: "openai-codex/model", label: "Codex", provider: "openai-codex" };
  const f = await fixture((id, body) => {
    if (body.op === "commands") return Response.json({ commands: [{ name: "reload" }, { name: "login", description: "obsolete" }] });
    if (body.op === "models") return Response.json({ models: approve ? [model] : [] });
    assert.equal(id, "tau-exact");
    assert.equal(body.loginHostId, "host-exact");
    if (body.op === "provider_login_state" && approve) return Response.json({ state: "complete", credential: fakeToken });
    return Response.json({ state: "pending", deviceCode: note, notification: { message: fakeToken } });
  }, {
    listProviders: async () => [{ id: "openai-codex", authMethods: [{ id: "oauth" }] }],
    loginProvider: async () => { serverLogins++; await sdk; },
  });
  assert.deepEqual((await f.get("/sessions/tau-exact/commands")).commands.map(command => command.name), ["reload", "login"]);
  const login = await f.post("/sessions/tau-exact/command", { text: " /login " });
  assert.deepEqual(await login.json(), { action: "machine-login", device: "tau", hostId: "host-exact" });
  assert.equal(serverLogins, 0);
  assert.deepEqual(f.calls.map(call => call.body.op), ["commands"]);
  assert.equal((await f.post("/sessions/tau-exact/command", { text: "/login two args" })).status, 400);
  assert.equal((await f.post("/sessions/tau-exact/command", { text: "/login BAD!" })).status, 400);
  assert.deepEqual(
    await (await f.post("/sessions/tau-exact/command", { text: "/login ai-ultra" })).json(),
    { action: "machine-login", device: "tau", hostId: "host-exact", providerId: "google-ai-ultra" },
  );
  assert.deepEqual(
    await (await f.post("/sessions/tau-exact/command", { text: "/login agy" })).json(),
    { action: "machine-login", device: "tau", hostId: "host-exact", providerId: "antigravity" },
  );
  assert.equal((await f.post("/sessions/tau-exact/message", { op: "provider_login_start" })).status, 400);
  assert.equal((await f.start("tau-exact", "mac")).status, 409);
  assert.equal((await f.start("tau-exact", "tau", "previous-host")).status, 409);
  assert.equal((await f.start("absent")).status, 503);
  assert.deepEqual((await f.get("/sessions/tau-exact/models")).models, []);

  const web = await f.post("/providers/openai-codex/login", { type: "oauth" });
  assert.equal(web.status, 202);
  const start = await f.start("tau-exact");
  assert.equal(start.status, 202);
  assert.equal(start.headers.get("cache-control"), "no-store");
  assert.equal((await f.start("tau-exact")).status, 409);
  assert.equal((await f.post("/providers/openai-codex/login", { type: "oauth" })).status, 409);
  const id = (await start.json()).flow.id;
  const pending = await waitFor(async () => { const flow = await f.view(id); return flow.notification && flow; });
  assert.deepEqual(pending.notification, { type: "device_code", verificationUri: url, userCode: "DEMO-1234" });
  assert.equal(pending.prompt, undefined);
  assert.equal((await f.app.request(flowPath(id))).headers.get("cache-control"), "no-store");
  assert.equal((await f.post(`${flowPath(id)}/input`, { promptId: "p_1", value: fakeToken })).status, 409);
  assert.doesNotMatch(JSON.stringify(pending), new RegExp(fakeToken));
  approve = true;
  const complete = await waitFor(async () => { const flow = await f.view(id); return flow.state === "complete" && flow; });
  assert.deepEqual(complete, { id, providerId: "openai-codex", authType: "oauth", state: "complete" });
  assert.deepEqual((await f.get("/sessions/tau-exact/models")).models, [model]);
  assert.equal(serverLogins, 1);
  const ops = f.calls.filter(call => call.body.op.startsWith("provider_login"));
  assert.deepEqual(ops.map(call => [call.id, call.body.op]), [["tau-exact", "provider_login_start"], ["tau-exact", "provider_login_state"]]);
  assert.equal(ops[0].body.loginId, ops[1].body.loginId);
  assert.deepEqual(Object.keys(ops[1].body).sort(), ["loginHostId", "loginId", "op"]);
  assert.doesNotMatch(JSON.stringify(f.calls), new RegExp(fakeToken));
  finishSettings();
});

test("cancel targets the original host even if its start reply is still pending", async () => {
  let release;
  const started = new Promise(resolve => { release = resolve; });
  const f = await fixture((_id, body) => body.op === "provider_login_start"
    ? started : Response.json({ state: "cancelled", access: fakeToken }));
  const { flow } = await (await f.start("tau-exact")).json();
  await f.cancel(flow.id);
  await waitFor(() => f.calls.some(({ body }) => body.op === "provider_login_cancel"));
  release(Response.json({ state: "pending", deviceCode: note }));
  const view = await f.view(flow.id);
  assert.equal(view.state, "cancelled");
  assert.equal(view.notification, undefined);
  assert.deepEqual(f.calls.map(({ id, body }) => [id, body.op, body.loginHostId]), [
    ["tau-exact", "provider_login_start", "host-exact"],
    ["tau-exact", "provider_login_cancel", "host-exact"],
  ]);
});

test("old pi-sync, hostile reply details, and replacement of a session fail without leaking", async t => {
  const logs = [];
  t.mock.method(console, "error", (...args) => logs.push(args));
  const f = await fixture((_id, body) => {
    if (body.op === "commands") return Response.json({ error: "empty_message" }, { status: 400 });
    if (body.op === "provider_login_cancel") return Response.json({ state: "cancelled" });
    if (body.loginHostId === "host-exact") return Response.json({ error: "empty_message", message: fakeToken }, { status: 400 });
    return Response.json({ state: "pending", deviceCode: { ...note, verificationUri: `${url}?token=${fakeToken}` } });
  });
  const waitState = (id, state) => waitFor(async () => { const flow = await f.view(id); return flow.state === state && flow; });
  assert.deepEqual((await f.get("/sessions/tau-exact/commands")).commands.map(command => command.name), ["login"]);
  const old = (await (await f.start("tau-exact")).json()).flow.id;
  assert.match((await waitState(old, "error")).error.message, /newer pi-sync on tau/);
  const sibling = (await (await f.start("tau-sibling")).json()).flow.id;
  const other = (await (await f.start("mac", "mac")).json()).flow.id;
  await f.cancel(other);
  assert.equal((await f.view(sibling)).notification, undefined);
  assert.equal((await f.view(sibling)).state, "pending");
  await f.setLive(sessions.map(session => session.sessionId === "tau-sibling" ? { ...session, hostId: "replaced" } : session));
  assert.match((await waitState(sibling, "error")).error.message, /session on tau disconnected or closed/i);
  assert.equal(f.calls.some(({ body }) => body.loginHostId === "replaced"), false);
  assert.doesNotMatch(JSON.stringify([logs, await f.view(old), await f.view(sibling)]), new RegExp(fakeToken));
});

test("google-ai-ultra relays auth_url, secondary info notice, and manual_code via provider_login_input", async () => {
  let submittedValue = null;
  const f = await fixture((id, body) => {
    assert.equal(id, "tau-exact");
    if (body.op === "provider_login_providers") {
      return Response.json({
        providers: [
          { id: "google-ai-ultra", name: "Google AI Ultra", configured: false, sourceLabel: null, authMethods: [{ id: "oauth", label: "Google AI Ultra", subscription: true }] },
          { id: "antigravity", name: "Antigravity", configured: true, sourceLabel: "bryan@example.com", authMethods: [{ id: "oauth", label: "Antigravity (Google)", subscription: true }], installed: true },
        ],
      });
    }
    if (body.op === "provider_login_input") {
      assert.equal(body.promptId, "p_1");
      submittedValue = body.value;
      return Response.json({ state: "pending" });
    }
    if (submittedValue) return Response.json({ state: "complete" });
    return Response.json({
      state: "pending",
      notification: { type: "auth_url", url: "https://accounts.google.com/o/oauth2/v2/auth?x=1", instructions: "Sign in with Google." },
      notices: [{ type: "info", message: "Unpaid Services terms apply." }],
      prompt: { id: "p_1", type: "manual_code", message: "Paste callback URL", placeholder: "http://localhost:8085/oauth2callback?code=..." },
    });
  });

  const list = await f.get("/sessions/tau-exact/provider-login/providers");
  assert.equal(list.source, "machine");
  assert.deepEqual(list.providers.map(p => p.id), ["google-ai-ultra", "antigravity"]);

  const res = await f.post("/sessions/tau-exact/provider-login", {
    providerId: "google-ai-ultra",
    device: "tau",
    hostId: "host-exact",
  });
  assert.equal(res.status, 202);
  const flowId = (await res.json()).flow.id;
  const waiting = await waitFor(async () => {
    const flow = await f.view(flowId);
    return flow.state === "waiting_input" && flow.prompt && flow;
  });
  assert.equal(waiting.notification.type, "auth_url");
  assert.equal(waiting.notices.length, 1);
  assert.equal(waiting.notices[0].message, "Unpaid Services terms apply.");

  const submitRes = await f.post(flowPath(flowId) + "/input", {
    promptId: waiting.prompt.id,
    value: "http://localhost:8085/oauth2callback?code=good",
  });
  assert.equal(submitRes.status, 202);
  const done = await waitFor(async () => {
    const flow = await f.view(flowId);
    return flow.state === "complete" && flow;
  });
  assert.equal(done.providerId, "google-ai-ultra");
  assert.equal(submittedValue, "http://localhost:8085/oauth2callback?code=good");
  assert.ok(f.calls.some(c => c.body.op === "provider_login_input" && c.body.promptId === "p_1"));
});

test("session-scoped antigravity /login routes through agy_* ops on the exact session", async () => {
  let agyState = "checking";
  const f = await fixture((id, body) => {
    assert.equal(id, "tau-exact");
    if (body.op === "agy_login") return Response.json({ loginId: "agy-1", url: "https://accounts.google.com/o/oauth2/auth?agy=1" });
    if (body.op === "agy_code") {
      agyState = body.code === "agy-ok" ? "complete" : "error";
      return Response.json({ state: "checking" });
    }
    if (body.op === "agy_login_state") return Response.json({ state: agyState });
    return Response.json({ ok: true });
  });
  const res = await f.post("/sessions/tau-exact/provider-login", {
    providerId: "antigravity",
    device: "tau",
    hostId: "host-exact",
  });
  assert.equal(res.status, 202);
  const flowId = (await res.json()).flow.id;
  const waiting = await waitFor(async () => {
    const flow = await f.view(flowId);
    return flow.state === "waiting_input" && flow.prompt && flow;
  });
  assert.equal(waiting.notification.type, "auth_url");
  await f.post(flowPath(flowId) + "/input", { promptId: waiting.prompt.id, value: "agy-ok" });
  const done = await waitFor(async () => {
    const flow = await f.view(flowId);
    return flow.state === "complete" && flow;
  });
  assert.equal(done.providerId, "antigravity");
  assert.deepEqual(f.calls.map(c => c.body.op), ["agy_login", "agy_code", "agy_login_state"]);
});
