import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import { Hono } from "hono";
import { EventHub } from "../server/events.js";
import { createPush, registerPushRoutes } from "../server/push.js";

const KEYS = { p256dh: "p".repeat(87), auth: "a".repeat(22) };
const device = name => ({ endpoint: `https://web.push.apple.com/${name}`, keys: KEYS });
const settle = () => new Promise(resolve => setTimeout(resolve, 5));

function setup(t, over = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-push-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "push.json");
  const hub = new EventHub();
  const sent = [];
  const clock = { at: 1_000_000 };
  let keyPairs = 0;
  const webpush = {
    generateVAPIDKeys: () => ({ publicKey: `public-${++keyPairs}`, privateKey: "private" }),
    sendNotification: async (sub, body) => { sent.push({ to: sub.endpoint.split("/").pop(), ...JSON.parse(body) }); if (over.fail) throw over.fail; },
  };
  const make = () => createPush({ hub, file, webpush, now: () => clock.at, quietStartMs: 0, log: () => {}, describe: id => ({ title: `Session ${id}`, project: "castaway", device: "tau", background: id === "prime-run" }), ...over.options });
  return { file, hub, sent, clock, make, push: make() };
}

test("each device hears about what it chose, and only finished turns the user started count as theirs", async t => {
  const { hub, sent, push } = setup(t);
  push.subscribe(device("questions"), "questions");
  push.subscribe(device("mine"), "mine");
  push.subscribe(device("all"), "all");
  const heard = async () => { await settle(); return sent.splice(0).map(m => m.to); };

  hub.emit("a", "turn_end", { reason: "done" });
  assert.deepEqual(await heard(), ["all"], "a turn started elsewhere");
  push.expect("a");
  hub.emit("a", "turn_end", { reason: "errored", willRetry: true });
  assert.deepEqual(await heard(), [], "a turn that is retried has not ended");
  hub.emit("a", "turn_end", { reason: "done" });
  assert.deepEqual(await heard(), ["mine", "all"], "a turn started here");
  hub.emit("a", "turn_end", { reason: "done" });
  assert.deepEqual(await heard(), ["all"], "the next one is not the user's again");
  push.expect("a");
  hub.emit("a", "turn_end", { reason: "stopped" });
  hub.emit("prime-run", "turn_end", { reason: "done" });
  hub.emit("a", "turn_end", { watch: true });
  assert.deepEqual(await heard(), []);

  hub.emit("a", "extension_ui_request", { title: "Merge it?" });
  hub.emit("a", "extension_ui_request", { title: "Merge it?" });
  await settle();
  assert.deepEqual(sent.map(m => m.to), ["questions", "mine", "all"], "a repeated question is sent once");
  assert.deepEqual([sent[0].title, sent[0].body, sent[0].sessionId], ["Session a", "Merge it?\ncastaway · tau", "a"]);
  sent.length = 0;
  hub.emit("a", "extension_ui_resolved", {});
  hub.emit("a", "extension_ui_request", { title: "And deploy?" });
  assert.equal((await heard()).length, 3);
});

test("a machine's dialog is sent once while it waits, and not again after a restart", async t => {
  const { hub, sent, push, make } = setup(t);
  push.subscribe(device("phone"), "questions");
  const waiting = { sessions: [{ id: "r", waiting: true, waitingDialog: "Allow bash?" }] };
  hub.emit("r", "extension_ui_request", { title: "Allow bash?" });
  hub.emit(null, "remote_sessions", waiting);
  hub.emit(null, "remote_sessions", waiting);
  await settle();
  assert.equal(sent.length, 1);
  hub.emit(null, "remote_sessions", { sessions: [{ id: "r", waiting: false }] });
  hub.emit(null, "remote_sessions", waiting);
  await settle();
  assert.equal(sent.length, 2);

  hub.listeners.clear();
  const quiet = setup(t, { options: { quietStartMs: 20_000 } });
  quiet.push.subscribe(device("phone"), "questions");
  quiet.hub.emit(null, "remote_sessions", waiting);
  quiet.clock.at += 21_000;
  quiet.hub.emit(null, "remote_sessions", waiting);
  await settle();
  assert.equal(quiet.sent.length, 0, "it was waiting before the start");
  assert.equal(make().hasDevices(), true, "devices survive a restart");
});

test("a device showing pi-web is left alone until it stops reporting", async t => {
  const { hub, sent, clock, push } = setup(t);
  push.subscribe(device("phone"), "all");
  push.presence(device("phone").endpoint, true);
  hub.emit("a", "turn_end", {});
  await settle();
  assert.equal(sent.length, 0);
  clock.at += 46_000; // a phone that froze the page never says goodbye
  hub.emit("a", "turn_end", {});
  await settle();
  assert.equal(sent.length, 1);
  push.presence(device("phone").endpoint, true);
  push.presence(device("phone").endpoint, false);
  hub.emit("a", "turn_end", {});
  await settle();
  assert.equal(sent.length, 2);
});

test("keys are made once and kept private; a device that is gone is forgotten; only push services are called", async t => {
  const { file, hub, push, make } = setup(t, { fail: Object.assign(new Error("gone"), { statusCode: 410 }) });
  const [a, b] = await Promise.all([push.publicKey(), push.publicKey()]);
  assert.equal(a, b);
  assert.equal(await make().publicKey(), a);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  push.subscribe(device("old"), "all");
  hub.emit("a", "turn_end", {});
  await settle();
  assert.equal(push.hasDevices(), false);
  for (const endpoint of ["http://web.push.apple.com/x", "https://127.0.0.1/x", "https://web.push.apple.com.evil.test/x", "https://web.push.apple.com:8443/x", "nope"]) {
    assert.throws(() => push.subscribe({ endpoint, keys: KEYS }, "all"), error => error.status === 400, endpoint);
  }
});

test("routes: messages sent here count as the user's, refused ones do not", async t => {
  const { hub, sent, push } = setup(t);
  const api = new Hono();
  registerPushRoutes(api, push);
  api.post("/sessions/:id/message", c => c.json({}, c.req.param("id") === "refused" ? 409 : 200));
  api.get("/roles/runs/:id", c => c.json({ run: { id: "1", sessionId: "role-session" } }));
  const send = (method, url, body) => api.request(url, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  assert.equal((await send("PUT", "/push/device", { subscription: device("phone"), mode: "mine" })).status, 200);
  assert.equal((await send("PUT", "/push/device", { subscription: { endpoint: "https://example.com" } })).status, 400);
  assert.deepEqual(Object.keys(await (await api.request("/push")).json()), ["publicKey"], "the private key never leaves");
  await send("POST", "/sessions/ok/message", { text: "hi" });
  await send("POST", "/sessions/refused/message", { text: "hi" });
  const run = await (await api.request("/roles/runs/1")).json();
  assert.equal(run.run.sessionId, "role-session", "the answer still reaches the page");
  for (const id of ["ok", "refused", "role-session"]) hub.emit(id, "turn_end", {});
  await settle();
  assert.deepEqual(sent.map(m => m.sessionId), ["ok", "role-session"]);
  assert.equal((await send("POST", "/push/test", { endpoint: device("phone").endpoint })).status, 200);
  assert.equal((await send("POST", "/push/test", { endpoint: "https://web.push.apple.com/unknown" })).status, 404);
});

test("the service worker shows every push and opens its session", async () => {
  const handlers = {}, shown = [], posted = [], opened = [];
  let clients = [];
  const self = {
    addEventListener: (type, fn) => { handlers[type] = fn; },
    location: { origin: "https://pi.test" },
    registration: { scope: "https://pi.test/app/", showNotification: async (title, options) => { shown.push({ title, ...options }); } },
    clients: { matchAll: async () => clients, openWindow: async url => { opened.push(url); } },
  };
  vm.runInNewContext(fs.readFileSync(new URL("../public/sw.js", import.meta.url), "utf8"), { self, caches: {}, URL });
  const fire = async (type, event) => { let work; handlers[type]({ ...event, waitUntil: p => { work = p; } }); await work; };
  await fire("push", { data: { json: () => ({ title: "Fix it", body: "Finished", sessionId: "s1" }) } });
  await fire("push", { data: { json: () => { throw new Error("bad"); } } });
  assert.deepEqual(shown.map(n => [n.title, n.tag]), [["Fix it", "s1"], ["pi", undefined]]);
  const click = () => fire("notificationclick", { notification: { close() {}, data: { sessionId: "s1" } } });
  await click();
  assert.deepEqual(opened, ["https://pi.test/app/?s=s1"]);
  clients = [{ focus: async () => {}, postMessage: m => posted.push({ ...m }) }];
  await click();
  assert.deepEqual(posted, [{ type: "OPEN_SESSION", sessionId: "s1" }]);
  assert.equal(opened.length, 1);
});
