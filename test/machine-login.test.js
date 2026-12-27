import assert from "node:assert/strict";
import { test } from "node:test";
import { Hono } from "hono";
import { AuthFlowManager } from "../server/auth-flows.js";
import { agyLogin, registerMachineLoginRoutes } from "../server/machine-login.js";

const URL_SHOWN = "https://accounts.google.com/o/oauth2/auth?state=x";
const until = async check => { for (let i = 0; i < 100 && !check(); i++) await new Promise(r => setTimeout(r, 10)); };

/** A machine whose agy accepts the code "good". */
function machine({ reply } = {}) {
  const ops = [];
  let state = "waiting_code";
  return {
    ops,
    list: () => [{ id: "s-mac", device: "macbook" }, { id: "s-tau", device: "tau" }],
    message: async (id, payload) => {
      ops.push([id, payload.op]);
      if (reply) return reply;
      if (payload.op === "agy_status") return { status: 200, body: { installed: true, signedIn: true, account: "me@example.com" } };
      if (payload.op === "agy_login") return { status: 200, body: { loginId: "l1", url: URL_SHOWN } };
      if (payload.op === "agy_code") { state = payload.code === "good" ? "complete" : "error"; return { status: 200, body: { state: "checking" } }; }
      if (payload.op === "agy_login_state") return { status: 200, body: { state } };
      return { status: 200, body: { ok: true } };
    },
  };
}

function appFor(remote) {
  const flows = new AuthFlowManager({});
  const app = new Hono();
  registerMachineLoginRoutes(app, remote, flows);
  return { app, flows };
}

test("machine sign-in passes the URL and code between the browser and that machine's session", async () => {
  const remote = machine();
  const { app, flows } = appFor(remote);
  assert.deepEqual(await (await app.request("/machines/tau/sign-ins")).json(), { antigravity: { installed: true, signedIn: true, account: "me@example.com" } });
  const res = await app.request("/machines/tau/sign-ins/antigravity", { method: "POST" });
  assert.equal(res.status, 202);
  const flow = flows.get((await res.json()).flow.id);
  await until(() => flow.state === "waiting_input");
  assert.equal(flow.view().notification.url, URL_SHOWN);
  assert.equal((await app.request("/machines/macbook/sign-ins/antigravity", { method: "POST" })).status, 409, "one sign-in at a time");
  flow.submit(flow.view().prompt.id, "good");
  await until(() => flow.state === "complete");
  assert.equal(flow.state, "complete");
  assert.ok(remote.ops.every(([id]) => id === "s-tau"));
  assert.equal(remote.ops.some(([, op]) => op === "agy_cancel"), false);
});

test("a refused code is explained, and cancelling stops agy on the machine", async () => {
  const remote = machine();
  const { app, flows } = appFor(remote);
  const start = async () => flows.get((await (await app.request("/machines/tau/sign-ins/antigravity", { method: "POST" })).json()).flow.id);
  const refused = await start();
  await until(() => refused.state === "waiting_input");
  refused.submit(refused.view().prompt.id, "sekret");
  await until(() => refused.state === "error");
  assert.match(refused.view().error.message, /tau did not accept that code/);
  assert.doesNotMatch(JSON.stringify(refused.view()), /sekret/);

  const cancelled = await start();
  await until(() => cancelled.state === "waiting_input");
  cancelled.cancel();
  await until(() => remote.ops.at(-1)[1] === "agy_cancel");
  assert.deepEqual(remote.ops.at(-1), ["s-tau", "agy_cancel"]);
});

test("a machine with no session, or an old pi-sync, says what to do", async () => {
  const { app } = appFor(machine({ reply: { status: 400, body: { error: "empty_message" } } }));
  const old = await app.request("/machines/tau/sign-ins");
  assert.equal(old.status, 409);
  assert.match((await old.json()).message, /newer pi-sync on tau/);
  assert.match((await (await app.request("/machines/other/sign-ins")).json()).message, /Open a pi session on other/);
  await assert.rejects(agyLogin(machine({ reply: { status: 409, body: { error: "agy_not_installed", message: "agy is not installed on this machine." } } }), "tau", {}), /not installed/);
});

test("machine usage is asked of that machine's session, and an older pi-sync says to update", async () => {
  const asked = [];
  const remote = { ...machine(), message: async (id, payload) => { asked.push([id, payload]); return { status: 200, body: { installed: true, state: "checking" } }; } };
  assert.deepEqual(await (await appFor(remote).app.request("/machines/tau/usage?refresh=1")).json(), { installed: true, state: "checking" });
  assert.deepEqual(asked, [["s-tau", { op: "usage", refresh: true }]]);
  const old = await appFor(machine({ reply: { status: 400, body: { error: "empty_message" } } })).app.request("/machines/tau/usage");
  assert.equal(old.status, 409);
  assert.match((await old.json()).message, /Showing usage needs a newer pi-sync on tau/);
  assert.match((await (await appFor(machine()).app.request("/machines/other/usage")).json()).message, /Open a pi session on other first: usage is read through it/);
});
