import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { createRemoteWorkspaces, registerRemoteRoutes } from "../server/remote-workspaces.js";
import { EventHub } from "../server/events.js";

const flush = () => new Promise(r => setImmediate(r));

test("web remembers agent sessions, passes worker events on, and posts to sessions", async () => {
  const cachePath = path.join(mkdtempSync(path.join(tmpdir(), "remote-workspaces-")), "remote-projects.json");
  const posted = [];
  const frame = `data: ${JSON.stringify({ seq: 1, sessionId: "s0", type: "turn_end", reason: "done" })}\n\n`;
  const fetchImpl = async (url, init = {}) => {
    const p = new URL(url).pathname.replace("/v1/workspaces", "");
    const method = init.method || "GET";
    if (p === "") return Response.json({ workspaces: [{ name: "ws1", repository: "a/b", state: "running" }] });
    if (p === "/ws1/api/state") return Response.json({ projects: [{ id: "p1", sessions: [{ id: "s0", title: "Hello" }] }] });
    if (p === "/ws1/api/events") return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(frame)); } }));
    if (method === "POST") { posted.push([p, init.body instanceof ReadableStream ? "stream" : JSON.parse(init.body)]); return Response.json(p.endsWith("/sessions") ? { id: "s1" } : { ok: true }); }
    return Response.json({}, { status: 404 });
  };
  const events = [];
  const opts = { url: "http://w", hub: new EventHub(), fetchImpl, cachePath, modelAuthSyncMs: 0, retryMs: 60_000, onEvent: (...a) => a[0] && events.push(a) };
  const remote = createRemoteWorkspaces(opts);
  try {
    const api = new Hono();
    registerRemoteRoutes(api, remote);
    const res = await api.request("/projects/p1/sessions", { method: "POST", body: JSON.stringify({ agent: "nightly" }) });
    assert.deepEqual(await res.json(), { id: "s1" });
    assert.deepEqual(remote.agentOf("s1"), { agent: "nightly", kind: "agent" });
    assert.equal(remote.agentOf("s0"), null);
    await flush();
    assert.deepEqual(events, [["s0", "turn_end", { reason: "done" }]]);
    assert.deepEqual(await remote.sessionPost("s0", "/message", { text: "go" }), { status: 200, body: { ok: true } });
    assert.deepEqual(posted, [["/ws1/api/projects/p1/sessions", { agent: "nightly" }], ["/ws1/api/sessions/s0/message", { text: "go" }]]);
    assert.equal((await remote.sessionPost("nope", "/message", {})).status, 404);
  } finally { remote.stop(); }
  const again = createRemoteWorkspaces({ ...opts, onEvent: null });
  assert.deepEqual(again.agentOf("s1"), { agent: "nightly", kind: "agent" }, "survives a restart");
  again.stop();
});

test("after a restart with no browser, forwarding a create or a message subscribes web to that worker's events", async () => {
  const cachePath = path.join(mkdtempSync(path.join(tmpdir(), "remote-workspaces-")), "remote-projects.json");
  // The cached sidebar makes the owners known, so nothing polls /api/state.
  writeFileSync(cachePath, JSON.stringify({ ws1: [{ id: "p1", sessions: [{ id: "s0", title: "Hello" }] }] }));
  let streams = 0;
  const frame = `data: ${JSON.stringify({ seq: 1, sessionId: "s0", type: "turn_end", reason: "done" })}\n\n`;
  const fetchImpl = async (url, init = {}) => {
    const p = new URL(url).pathname.replace("/v1/workspaces", "");
    if (p === "/ws1/api/events") { streams++; return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(frame)); } })); }
    if ((init.method || "GET") === "POST") return Response.json(p.endsWith("/sessions") ? { id: "s1" } : { ok: true });
    return Response.json({ error: "unexpected" }, { status: 500 });
  };
  const events = [];
  const remote = createRemoteWorkspaces({ url: "http://w", hub: new EventHub(), fetchImpl, cachePath, modelAuthSyncMs: 0, retryMs: 60_000, onEvent: (...a) => events.push(a) });
  try {
    const api = new Hono();
    registerRemoteRoutes(api, remote);
    await api.request("/sessions/s0/stop", { method: "POST" });
    await flush();
    assert.equal(streams, 0, "other calls do not subscribe");
    assert.equal((await api.request("/sessions/s0/message", { method: "POST", body: JSON.stringify({ text: "go" }) })).status, 200);
    await flush();
    assert.equal(streams, 1);
    assert.deepEqual(events, [["s0", "events_resync", {}], [null, "worker_connected", { workspace: "ws1" }], ["s0", "turn_end", { reason: "done" }]], "a new stream tells each known session of the worker about the gap");
    await api.request("/projects/p1/sessions", { method: "POST", body: JSON.stringify({ agent: "nightly" }) });
    await flush();
    assert.equal(streams, 1, "one stream per worker");
  } finally { remote.stop(); }

  const answer = createRemoteWorkspaces({ url: "http://w", hub: new EventHub(), fetchImpl, cachePath, modelAuthSyncMs: 0, retryMs: 60_000 });
  try {
    await answer.sessionPost("s0", "/extension-ui/answer", {});
    await flush();
    assert.equal(streams, 2, "an answer subscribes too");
  } finally { answer.stop(); }
});

test("a role worker's closed runs are listed; a prime's are not", async () => {
  const cachePath = path.join(mkdtempSync(path.join(tmpdir(), "remote-workspaces-")), "remote-projects.json");
  const fetchImpl = async url => {
    const p = new URL(url).pathname.replace(/^\/v1/, "");
    if (p === "/workspaces") return Response.json({ workspaces: [
      { name: "role", repository: "project:homelab-op", grant: "op", provider: "openshell", state: "running" },
      { name: "prime", repository: "project:labrat", state: "running" },
    ] });
    if (p === "/grants") return Response.json({ grants: [{ name: "op", role: "infra/op", provider: "openshell", repos: ["project:homelab-op"] }] });
    if (p.endsWith("/api/state")) return Response.json({ projects: [{ id: "p", sessions: [], closed: [{ id: `run-${p.split("/")[2]}`, title: "x" }] }] });
    return Response.json({}, { status: 503 });
  };
  const remote = createRemoteWorkspaces({ url: "http://w", hub: new EventHub(), fetchImpl, cachePath, modelAuthSyncMs: 0, retryMs: 60_000 });
  try {
    remote.markAgent("run-role", "infra/op", "run");
    remote.markAgent("run-prime", "labrat", "run");
    const { projects, roles } = await remote.refresh();
    assert.equal(roles[0]?.workspace, "role");
    assert.deepEqual(projects.map(p => [p.workspace, p.closed.map(s => s.id)]), [["role", ["run-role"]], ["prime", []]]);
  } finally { remote.stop(); }
});

test("agent-sessions.json: an old bare name reads as an agent session, and session nodes carry the flag", async () => {
  const cachePath = path.join(mkdtempSync(path.join(tmpdir(), "remote-workspaces-")), "remote-projects.json");
  writeFileSync(path.join(path.dirname(cachePath), "agent-sessions.json"), JSON.stringify({ a0: "nightly", r0: { agent: "labrat", kind: "run" }, c0: { agent: "labrat", kind: "conversation" } }));
  const fetchImpl = async url => {
    const p = new URL(url).pathname.replace("/v1/workspaces", "");
    if (p === "") return Response.json({ workspaces: [{ name: "ws1", repository: "project:labrat", state: "running" }] });
    if (p === "/ws1/api/state") return Response.json({ projects: [{ id: "pp-labrat", sessions: [{ id: "c0", children: [{ id: "f0", children: [] }] }, { id: "r0", children: [] }, { id: "a0", children: [] }, { id: "s0", children: [] }], closed: [{ id: "r1" }, { id: "a1" }, { id: "e1" }] }] });
    return Response.json({}, { status: 503 });
  };
  const remote = createRemoteWorkspaces({ url: "http://w", hub: new EventHub(), fetchImpl, cachePath, modelAuthSyncMs: 0, retryMs: 60_000 });
  try {
    assert.deepEqual(remote.agentOf("a0"), { agent: "nightly", kind: "agent" });
    remote.markAgent("a1", "nightly");
    remote.markAgent("r1", "labrat", "run");
    assert.deepEqual(remote.agentOf("a1"), { agent: "nightly", kind: "agent" }, "only the run door marks runs");
    const onDisk = JSON.parse(readFileSync(path.join(path.dirname(cachePath), "agent-sessions.json"), "utf8"));
    const { started, ...run } = onDisk.r1;
    assert.deepEqual([onDisk.a1, run], ["nightly", { agent: "labrat", kind: "run" }], "an agent session stays the bare name older builds read");
    assert.ok(Math.abs(Date.now() - Date.parse(started)) < 60_000, `a run's start is now (${started})`);
    assert.equal(remote.conversationOf("labrat"), "c0");
    remote.markAgent("c0", null);
    assert.equal(remote.conversationOf("labrat"), null);
    remote.markAgent("c0", "labrat", "conversation");
    const [project] = (await remote.refresh()).projects;
    const flags = nodes => nodes.map(n => [n.id, n.agent, n.agentKind, ...(n.children.length ? [flags(n.children)] : [])]);
    assert.deepEqual(flags(project.sessions), [["c0", "labrat", "conversation", [["f0", undefined, undefined]]], ["r0", "labrat", "run"], ["a0", "nightly", "agent"], ["s0", undefined, undefined]]);
    assert.deepEqual(project.closed.map(s => s.id), ["a1", "e1"], "a closed run is not listed with closed conversations");
  } finally { remote.stop(); }
});
