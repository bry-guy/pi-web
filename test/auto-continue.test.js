import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createAutoContinue } from "../server/auto-continue.js";

const NOW = Date.parse("2026-12-04T10:00:00Z");
const ago = minutes => new Date(NOW - minutes * 60_000).toISOString();
const stopped = (sessionId, project, device, minutes = 4) => [sessionId, { sessionId, title: sessionId, project, interrupted: { device, at: ago(minutes) } }];

function fakeRemote(workers, { openStatus = [] } = {}) {
  const calls = [];
  return {
    calls,
    list: async () => workers,
    workspaceAction: async (name, action) => { calls.push(`${action} ${name}`); return { status: 202, body: {} }; },
    waitReady: async name => { calls.push(`ready ${name}`); },
    createSession: async (name, projectId, body) => {
      calls.push(`open ${body.syncSessionId} in ${projectId} on ${name} (${body.mode})`);
      const status = openStatus.shift() ?? 200;
      return status < 300 ? { status, body: { id: body.syncSessionId } } : { status, body: { error: "not_ready" } };
    },
    sessionPost: async (id, rest, body) => { calls.push(`${rest} ${body.text} → ${id}`); return { status: 200, body: { ok: true } }; },
  };
}

test("a project turn that stopped on another device is continued once on the project's worker", async () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), "auto-continue-")), "auto-continued.json");
  const items = new Map([
    stopped("laptop-turn", "alpha", "brainbook"),
    stopped("worker-turn", "alpha", "web-ws-alpha"),
    stopped("old-turn", "alpha", "brainbook", 45),
    stopped("just-stopped", "alpha", "brainbook", 1),
    stopped("no-worker", "gamma", "brainbook"),
    stopped("sandboxed", "labrat", "brainbook"),
    ["running", { sessionId: "running", project: "alpha", interrupted: null }],
  ]);
  const workers = [
    { name: "ws-alpha", repository: "project:alpha", grant: "default", state: "sleeping" },
    { name: "ws-labrat", repository: "project:labrat", grant: "labrat", state: "running" },
  ];
  const remote = fakeRemote(workers, { openStatus: [503] });
  const logs = [];
  const auto = createAutoContinue({ remote, list: async () => items, path: file, log: m => logs.push(m), now: () => NOW, retryMs: 1 });
  await auto.tick();
  assert.deepEqual(remote.calls, [
    "wake ws-alpha",
    "ready ws-alpha",
    "open laptop-turn in pp-alpha on ws-alpha (synced)",
    "open laptop-turn in pp-alpha on ws-alpha (synced)",
    "/command /sync continue interrupted → laptop-turn",
  ], "a worker still fetching its project folder is asked again; web workers' own turns, very new or old ones, and projects without a default-grant worker are left alone");
  assert.match(logs.join("\n"), /continued laptop-turn in alpha on ws-alpha; its turn stopped on brainbook/);

  await auto.tick();
  assert.equal(remote.calls.length, 5, "never twice");
  const again = createAutoContinue({ remote, list: async () => items, path: file, log: () => {}, now: () => NOW });
  await again.tick();
  assert.equal(remote.calls.length, 5, "not after a restart either");
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, "utf8"))), [`laptop-turn@${ago(4)}`]);

  // The same conversation interrupted again later is a new interruption.
  items.set(...stopped("laptop-turn", "alpha", "brainbook", 3));
  await auto.tick();
  assert.equal(remote.calls.at(-1), "/command /sync continue interrupted → laptop-turn");
});

test("a failed continuation is logged and not retried; no sync server means nothing to do", async () => {
  const remote = fakeRemote([{ name: "ws-alpha", repository: "project:alpha", state: "running" }], { openStatus: [409] });
  const logs = [];
  const auto = createAutoContinue({ remote, list: async () => new Map([stopped("c", "alpha", "brainbook")]), log: m => logs.push(m), now: () => NOW });
  await auto.tick();
  await auto.tick();
  assert.equal(remote.calls.filter(call => call.startsWith("open")).length, 1);
  assert.match(logs.join("\n"), /could not continue c in alpha on ws-alpha: could not open it \(not_ready\)/);

  const idle = fakeRemote([]);
  await createAutoContinue({ remote: idle, list: async () => null, now: () => NOW }).tick();
  await createAutoContinue({ remote: idle, list: async () => { throw new Error("down"); }, now: () => NOW }).tick();
  assert.deepEqual(idle.calls, []);
});
