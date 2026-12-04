import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { createRemoteWorkspaces, registerRemoteRoutes } from "../server/remote-workspaces.js";
import { EventHub } from "../server/events.js";
import { syncListServer } from "./helpers/sync-list-server.js";
import { attachDetached, boundSessions, conversationsSoon, copyFacts, elsewhere, knownConversations, labelProjects, syncStanding } from "../server/pi-sync.js";

test("web lists pi projects other devices synced, next to project workers, without asking pi-sync on every refresh", async () => {
  const workers = [{ name: "ws-alpha", repository: "project:alpha", state: "sleeping" }];
  const fetchImpl = async url => new Response(JSON.stringify(String(url).endsWith("/v1/workspaces") ? { workspaces: workers } : {}), { status: 200 });
  let calls = 0;
  let answer = [{ name: "alpha", sessions: 1 }, { name: "beta", sessions: 2, lastActive: "2026-10-30T00:00:00Z" }];
  const syncedProjects = async () => { calls++; if (answer instanceof Error) throw answer; return answer; };
  const remote = createRemoteWorkspaces({ url: "http://workspaced", hub: new EventHub(), fetchImpl, modelAuthSyncMs: 0, syncedProjects, syncedTtlMs: 0 });
  try {
    const state = await remote.refresh();
    assert.deepEqual(state.piProjects.map(p => [p.name, p.workspace]), [["alpha", "ws-alpha"], ["beta", null]]);
    assert.deepEqual(state.piProjects[1].synced, { sessions: 2, lastActive: "2026-10-30T00:00:00Z" });

    answer = new Error("pi-sync down");
    const kept = await remote.refresh();
    assert.deepEqual(kept.piProjects.map(p => p.name), ["alpha", "beta"], "a failed pi-sync answer keeps the last list");
  } finally { remote.stop(); }

  calls = 0;
  answer = [{ name: "beta" }];
  const cached = createRemoteWorkspaces({ url: "http://workspaced", hub: new EventHub(), fetchImpl, modelAuthSyncMs: 0, syncedProjects, syncedTtlMs: 60_000 });
  try {
    await cached.refresh();
    await cached.refresh();
    assert.equal(calls, 1, "pi-sync is asked at most once per TTL");
  } finally { cached.stop(); }
});

// A session file's entries as pi writes them: a chain of ids, with pi-sync's detach marker as a custom entry.
const entries = (...ids) => ids.map(id => typeof id === "string" ? { type: "message", id } : id);
const link = (id, detached) => ({ type: "custom", customType: "pi-sync-link", id, data: { detached } });
const served = (sessionId, headEntryId, extra = {}) => [sessionId, { sessionId, headEntryId, updatedAt: new Date(Date.now() - 2 * 3600_000).toISOString(), devices: ["laptop"], leaseHolder: null, ...extra }];

test("a copy reads synced only when it ends in the entry the sync server's copy ends in", () => {
  const items = new Map([served("c", "e3")]);
  const standing = (copy, self = "web") => syncStanding(items, "c", copy, self);
  assert.equal(standing(copyFacts(entries("e1", "e2", "e3"))), "synced");
  assert.equal(standing(copyFacts(entries("e1", "e2", "e3", "e4"))), "not uploaded yet", "this copy holds turns the server lacks");
  const idle = type => ({ type, id: `s-${type}` });
  assert.equal(standing(copyFacts(entries("e1", "e2", "e3", idle("thinking_level_change"), idle("model_change")))), "synced", "pi-sync holds settings switches for the next turn");
  assert.equal(standing(copyFacts(entries("e1", "e2", "e3", idle("model_change"), "e4"))), "not uploaded yet", "a turn after the switch is not uploaded");
  assert.equal(standing(copyFacts(entries("e1", "e2", "e3", idle("session_info")))), "not uploaded yet", "a rename is uploaded when idle, so it counts");
  assert.equal(standing(copyFacts(entries("e1", "e2"))), "on laptop · 2h", "one entry behind is behind: no margin of time");
  assert.equal(standing(copyFacts(entries("e1", "e2", "x9"))), "on laptop · 2h", "both went on: the server has what this copy lacks");
  assert.equal(standing(copyFacts(entries("e1", "e2", "e3", link("d1", true)))), "not synced", "detached here, and the server has nothing more");
  assert.equal(standing(copyFacts(entries("e1", "e2", link("d1", true)))), "on laptop · 2h", "detached here and continued elsewhere: where it went on says more");
  assert.equal(syncStanding(new Map([served("c", "e3", { leaseHolder: "phone" })]), "c", copyFacts(entries("e1", "e2", "e3", link("d1", true))), "web"), "on phone · 2h", "detached here and held elsewhere");
  // A binding, not the marker, is what makes pi-sync sync a turn.
  const bound = (...items) => copyFacts(entries(...items), null, true);
  assert.equal(standing(bound("e1", link("d1", true), "e2", link("d2", false), "e3")), "synced", "attached again since");
  assert.equal(standing(bound("e1", link("d1", true), "e2", "e3")), "synced", "a bound copy syncs whatever a stale marker says");
  assert.equal(standing(copyFacts(entries("e1", "e2", "e3", link("d1", true), link("d2", false)))), "not synced", "a cleared marker with no binding is an attach that never finished");
  assert.deepEqual([copyFacts(entries("e1")).detached, bound("e1", link("d1", true)).detached, copyFacts(entries("e1", link("d1", false))).detached], [false, false, true]);
  assert.equal(syncStanding(items, "other", copyFacts(entries("e1"))), "not synced", "not on the server");
  const stopped = { interrupted: { device: "laptop", at: new Date(Date.now() - 3 * 60_000).toISOString() } };
  assert.equal(syncStanding(new Map([served("c", "e3", stopped)]), "c", copyFacts(entries("e1", "e2")), "web"), "stopped on laptop · 3m", "a turn that stopped mid-way says so, wherever this copy is");
  assert.equal(syncStanding(new Map([served("c", "e3", { ...stopped, leaseHolder: "phone" })]), "c", copyFacts(entries("e1", "e2", "e3")), "web"), "on phone · 2h", "picked up since");
  assert.equal(standing(null), null, "a copy that was not read gets no words");
  assert.equal(standing(copyFacts([])), null);
});

test("the device named as elsewhere is the lease holder, else another device, never this one", () => {
  const behind = copyFacts(entries("e1"));
  const same = copyFacts(entries("e1", "e2"));
  const where = (extra, copy, self) => elsewhere(served("c", "e2", extra)[1], copy, self)?.where;
  assert.equal(where({ devices: ["web", "laptop"] }, behind, "web"), "on laptop", "this worker read it last, but did not write it");
  assert.equal(where({ devices: ["web"] }, behind, "web"), "on another device");
  assert.equal(where({ devices: ["laptop"], leaseHolder: "phone" }, behind, "web"), "on phone");
  assert.equal(where({ leaseHolder: "phone" }, same, "web"), "on phone", "held elsewhere, even with the same entries");
  assert.equal(where({ leaseHolder: "web" }, same, "web"), undefined, "this device's own lease is not elsewhere");
  assert.equal(where({ leaseHolder: "phone" }, null, "web"), "on phone");
  assert.equal(where({}, null, "web"), undefined, "an unread copy is not called behind");
});

test("state gets each session's words, open or closed; a closed copy continued elsewhere names that device", () => {
  const copies = {
    same: copyFacts(entries("a1", "a2")),
    fork: copyFacts(entries("a1", "f1")),
    moved: copyFacts(entries("m1", link("m2", true))),
    "closed-same": copyFacts(entries("s1")),
    "closed-local": copyFacts(entries("l1")),
  };
  const projects = [{ id: "pp-eco", sessions: [{ id: "same", children: [{ id: "fork", children: [] }] }, { id: "unread", children: [] }], closed: [
    { id: "moved", title: "primes-impl", children: [] }, { id: "closed-same", title: "Done here", children: [] }, { id: "closed-local", title: "Never shared", children: [] },
  ] }, { id: "broken", error: "no git" }];
  const items = new Map([served("same", "a2"), served("moved", "m9"), served("closed-same", "s1")]);
  labelProjects(projects, { items, self: "web" }, id => copies[id] || null);
  const [project] = projects;
  assert.deepEqual([project.sessions[0].sync, project.sessions[0].children[0].sync], ["synced", "not synced"]);
  assert.equal("sync" in project.sessions[1], false);
  assert.deepEqual(project.closed.map(item => [item.id, item.sync]), [["moved", "on laptop · 2h"], ["closed-same", "synced"], ["closed-local", "not synced"]], "closed ones stay in one list");
  assert.equal("moved" in project, false);
});

test("the sync server's list is read without waiting, and is unknown after no answer", async () => {
  const items = new Map([served("c", "e1")]);
  let answer = items, calls = 0;
  const list = async () => { calls++; if (answer instanceof Error) throw answer; return answer; };
  const read = now => knownConversations({ list, device: async () => "web", now });
  const settle = () => new Promise(resolve => setTimeout(resolve, 5));
  const t0 = Date.now() + 3600_000;
  assert.equal(read(t0), null, "the first reading only starts the fetch");
  await settle();
  // The fetch stamps its answer with the clock, so later readings are placed after it.
  const t1 = Date.now();
  const first = read(t1);
  assert.deepEqual([first.items, first.self], [items, "web"]);
  assert.ok(Math.abs(first.at - t1) < 1_000, "it says when the list was read");
  assert.equal(calls, 1);
  answer = new Error("pi-sync down");
  assert.deepEqual(read(t1 + 31_000), first, "an answer under a minute old still serves while the next is fetched");
  await settle();
  assert.equal(calls, 2);
  assert.equal(read(Date.now()), null, "no answer: nothing is known, the old list is not kept");
  answer = null;
  read(Date.now() + 31_000);
  await settle();
  assert.equal(read(Date.now()), null, "no sync server set");
});

test("an answer waits briefly for the sync server's list being read, so the first one after an idle minute has it", async () => {
  const items = new Map([served("c", "e1")]);
  let delay = 30;
  const list = () => new Promise(resolve => setTimeout(() => resolve(items), delay));
  const soon = (waitMs, ahead) => conversationsSoon(waitMs, { list, device: async () => "web", now: Date.now() + ahead });
  assert.equal(knownConversations({ list, device: async () => "web", now: Date.now() + 31_000 }), null, "no list is held: reading without waiting only starts the read");
  assert.equal((await soon(500, 31_000))?.items, items, "it waited for the read and shows the list");
  await new Promise(resolve => setTimeout(resolve, 60));
  // A sync server slower than the wait does not hold the answer up.
  delay = 300;
  const started = Date.now();
  assert.equal(await soon(20, 3600_000), null);
  assert.ok(Date.now() - started < 200, "the wait is bounded");
  await new Promise(resolve => setTimeout(resolve, 320));
});

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

test("web tells browsers when a slow worker's answer lands after a sidebar drawn without sync words, and only then", async () => {
  let delay = 100;
  const fetchImpl = async (url, init) => {
    if (String(url).endsWith("/v1/workspaces")) return Response.json({ workspaces: [{ name: "ws-eco", repository: "project:eco", state: "running" }] });
    if (String(url).endsWith("/api/state")) {
      await new Promise((resolve, reject) => { setTimeout(resolve, delay).unref(); init.signal?.addEventListener("abort", () => reject(init.signal.reason)); });
      return Response.json({ projects: [{ id: "pp-eco", sessions: [{ id: "s1", sync: "synced", children: [] }], closed: [] }] });
    }
    return new Response("{}", { status: 503 });
  };
  const hub = new EventHub();
  const told = [];
  const emit = hub.emit.bind(hub);
  hub.emit = (id, type, data) => { if (type === "state_changed") told.push(data); return emit(id, type, data); };
  const remote = createRemoteWorkspaces({ url: "http://workspaced", hub, fetchImpl, modelAuthSyncMs: 0, stateTimeoutMs: 40, stateLimitMs: 1_000, stateFreshMs: 600 });
  try {
    // Two browsers load at once and neither gets an answer in time: one event when it lands, not one each.
    await Promise.all([remote.refresh(), remote.refresh()]);
    assert.deepEqual(told, [], "nothing to tell until the worker answers");
    await pause(150);
    assert.deepEqual(told, [{ workspace: "ws-eco" }]);

    // The worker stays slow, but its last answer is fresh and shows: no event, or every poll would cause the next.
    const [shown] = (await remote.refresh()).projects;
    assert.equal(shown.sessions[0].sync, "synced");
    await pause(150);
    assert.equal(told.length, 1, "a late answer that only replaces a fresh one is not announced");

    // A worker that never answers announces nothing.
    delay = 3_000;
    await pause(700);
    await remote.refresh();
    await pause(100);
    assert.equal(told.length, 1);
  } finally { remote.stop(); }
});

test("web passes sync words on from a worker's answer under a minute old, and never keeps them on disk", async () => {
  let state = "running";
  let delay = 0;
  const project = { id: "pp-eco", sessions: [{ id: "s1", sync: "synced", children: [{ id: "s2", sync: "not uploaded yet", children: [] }] }], closed: [{ id: "c1", title: "Closed", sync: "on laptop · 1h", children: [] }] };
  const fetchImpl = async (url, init) => {
    if (String(url).endsWith("/v1/workspaces")) return Response.json({ workspaces: [{ name: "ws-eco", repository: "project:eco", state }] });
    if (String(url).endsWith("/api/state")) {
      if (delay) await new Promise((resolve, reject) => { setTimeout(resolve, delay).unref(); init.signal?.addEventListener("abort", () => reject(init.signal.reason)); });
      return Response.json({ projects: [project] });
    }
    return new Response("{}", { status: 503 });
  };
  const cachePath = path.join(mkdtempSync(path.join(tmpdir(), "piweb-sync-words-")), "remote-projects.json");
  const words = p => [p.sessions[0].sync, p.sessions[0].children[0].sync, p.closed[0].sync];
  // The age limit is a minute in production; 600 ms here.
  const remote = createRemoteWorkspaces({ url: "http://workspaced", hub: new EventHub(), fetchImpl, modelAuthSyncMs: 0, cachePath, stateTimeoutMs: 40, stateLimitMs: 1_000, stateFreshMs: 600 });
  try {
    const [awake] = (await remote.refresh()).projects;
    assert.deepEqual(words(awake), ["synced", "not uploaded yet", "on laptop · 1h"]);
    assert.doesNotMatch(readFileSync(cachePath, "utf8"), /"sync"/, "the kept snapshot holds no sync words");

    // The worker turns slow: it misses the wait, and what it said last shows.
    delay = 100;
    const started = Date.now();
    const [slow] = (await remote.refresh()).projects;
    assert.ok(Date.now() - started < 95, "the sidebar does not wait for a slow worker");
    assert.deepEqual(words(slow), ["synced", "not uploaded yet", "on laptop · 1h"]);
    // Its answer comes after the wait, and is not thrown away: the next call shows it, sync words included.
    project.sessions[0].sync = "on phone · 1m";
    await pause(250);
    const [late] = (await remote.refresh()).projects;
    assert.equal(late.sessions[0].sync, "on phone · 1m", "the answer that came after the wait serves the next call");

    // Now it stops answering: once its last answer is over the age limit, that says nothing of sync.
    delay = 3_000;
    await pause(800);
    const [aged] = (await remote.refresh()).projects;
    assert.deepEqual(words(aged), [undefined, undefined, undefined]);
    assert.equal(aged.sessions[0].children.length, 1, "though it still lists the sessions");

    state = "sleeping";
    const [asleep] = (await remote.refresh()).projects;
    assert.equal(asleep.sessions.length, 1, "the kept snapshot still lists it");
    assert.deepEqual(words(asleep), [undefined, undefined, undefined], "but says nothing of a copy it cannot read now");
  } finally { remote.stop(); }

  // A new web process has only the snapshot, and a worker that does not answer in time.
  state = "running";
  const restarted = createRemoteWorkspaces({ url: "http://workspaced", hub: new EventHub(), fetchImpl, modelAuthSyncMs: 0, cachePath, stateTimeoutMs: 40, stateLimitMs: 100 });
  try {
    const [kept] = (await restarted.refresh()).projects;
    assert.deepEqual([kept.sessions.length, ...words(kept)], [1, undefined, undefined, undefined]);
  } finally { restarted.stop(); }
});

test("a worker is asked for its state once at a time, and an answer from before a close is dropped", async () => {
  const sessions = [{ id: "s1", children: [] }, { id: "s2", children: [] }];
  const waiting = [];
  let asked = 0;
  const fetchImpl = async (url, init) => {
    const p = new URL(url).pathname;
    if (p === "/v1/workspaces") return Response.json({ workspaces: [{ name: "ws-eco", repository: "project:eco", state: "running" }] });
    if (p.endsWith("/api/state")) {
      const listed = [...sessions];
      // Every request after the first is slow: it answers when the test lets it.
      if (++asked > 1) await new Promise(resolve => waiting.push(resolve));
      return Response.json({ projects: [{ id: "pp-eco", sessions: listed, closed: [] }] });
    }
    if (p.endsWith("/api/sessions/s2/close") && init?.method === "POST") return Response.json({ ok: true });
    return new Response("{}", { status: 503 });
  };
  const remote = createRemoteWorkspaces({ url: "http://workspaced", hub: new EventHub(), fetchImpl, modelAuthSyncMs: 0, stateTimeoutMs: 20, stateLimitMs: 1_000 });
  const api = new Hono();
  registerRemoteRoutes(api, remote);
  const shown = async () => (await remote.refresh()).projects[0].sessions.map(s => s.id);
  try {
    assert.deepEqual(await shown(), ["s1", "s2"]);
    assert.deepEqual(await shown(), ["s1", "s2"], "the second request is still out; the last answer shows");
    assert.deepEqual(await shown(), ["s1", "s2"]);
    assert.equal(asked, 2, "one request in flight per worker");
    // s2 is closed while that request, which still lists it, is out.
    sessions.pop();
    assert.equal((await api.request("/sessions/s2/close", { method: "POST" })).status, 200);
    waiting.shift()();
    await pause(20);
    assert.deepEqual(await shown(), ["s1"], "the late answer must not put the closed session back");
    assert.equal(asked, 3);
  } finally { for (const answer of waiting) answer(); remote.stop(); }
});

test("web lists a conversation its project's worker holds but no longer lists with the synced ones", async () => {
  const state = { projects: [{ id: "pp-eco", sessions: [{ id: "open", children: [] }], closed: [{ id: "shown", children: [{ id: "fork" }] }, { id: "old", children: [] }] }] };
  const fetchImpl = async url => {
    const p = new URL(url).pathname;
    if (p === "/v1/workspaces") return Response.json({ workspaces: [{ name: "ws-eco", repository: "project:eco", state: "running" }] });
    if (p.endsWith("/api/state")) return Response.json(state);
    return new Response("{}", { status: 503 });
  };
  const cachePath = path.join(mkdtempSync(path.join(tmpdir(), "piweb-synced-list-")), "remote-projects.json");
  // r1 is a prime's run: never a conversation to list.
  writeFileSync(path.join(path.dirname(cachePath), "agent-sessions.json"), JSON.stringify({ r1: { agent: "labrat", kind: "run", started: "2026-01-01T00:00:00.000Z" } }));
  const sync = await syncListServer(["open", "shown", "fork", "old", "away", "r1"].map(sessionId => ({ sessionId, project: "eco" })));
  const previous = { url: process.env.PI_SYNC_SERVER_URL, home: process.env.PI_WEB_HOME };
  process.env.PI_SYNC_SERVER_URL = sync.url;
  process.env.PI_WEB_HOME = path.dirname(cachePath);
  const remote = createRemoteWorkspaces({ url: "http://workspaced", hub: new EventHub(), fetchImpl, modelAuthSyncMs: 0, cachePath });
  const api = new Hono();
  registerRemoteRoutes(api, remote);
  const synced = async () => (await (await api.request("/pi-projects/eco/synced")).json()).sessions.map(item => item.sessionId).sort();
  try {
    await remote.refresh();
    assert.deepEqual(await synced(), ["away"], "what the worker lists, open or closed with its forks, is here");
    // A newer close pushes "old" past the worker's cut-off: no list of the worker's shows it any more.
    state.projects[0].closed.pop();
    await remote.refresh();
    assert.deepEqual(await synced(), ["away", "old"], "so the synced list does, and it stays reachable");
  } finally {
    remote.stop();
    await sync.close();
    for (const [name, value] of [["PI_SYNC_SERVER_URL", previous.url], ["PI_WEB_HOME", previous.home]]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("pi-sync's ready bindings are read from its file, again when it changes", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "piweb-bindings-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const file = path.join(dir, "sync-bindings.json");
  const binding = (nativeSessionId, state) => ({ nativeSessionId, state, serverUrl: "http://sync.test", canonicalSessionId: nativeSessionId, lastEtag: "1", materializedFile: `/s/${nativeSessionId}.jsonl` });
  try {
    assert.deepEqual([...boundSessions()], [], "no file: nothing is bound");
    writeFileSync(file, JSON.stringify({ version: 1, bindings: [binding("a", "ready"), binding("b", "setup_required")] }));
    assert.deepEqual([...boundSessions()], ["a"], "a binding waiting for /sync attach is not syncing");
    writeFileSync(file, JSON.stringify({ version: 1, bindings: [binding("a", "ready"), binding("b", "ready"), binding("c", "ready")] }));
    assert.deepEqual([...boundSessions()], ["a", "b", "c"]);
    // A torn read keeps the last reading.
    writeFileSync(file, "{");
    utimesSync(file, new Date(), new Date(Date.now() + 5_000));
    assert.deepEqual([...boundSessions()], ["a", "b", "c"]);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  }
});

test("a detached copy the sync server lists is attached before use, and only a ready binding proves it", async () => {
  const previous = { url: process.env.PI_SYNC_SERVER_URL, home: process.env.PI_WEB_HOME };
  process.env.PI_SYNC_SERVER_URL = "http://sync.test";
  process.env.PI_WEB_HOME = mkdtempSync(path.join(tmpdir(), "piweb-attach-"));
  const detached = copyFacts(entries("e1", link("d1", true)));
  const listed = async () => new Map([served("c", "e9")]);
  const refused = pattern => error => error.code === "sync_detached" && error.status === 409 && pattern.test(error.message);
  let ran = 0;
  const attach = async () => { ran++; };
  try {
    assert.equal(await attachDetached("c", detached, attach, { listed, bound: () => new Set(["c"]) }), true);
    assert.equal(ran, 1);
    // pi-sync's command came back without an error, but took nothing up: no binding, so the copy is still detached.
    await assert.rejects(attachDetached("c", detached, attach, { listed, bound: () => new Set() }), refused(/^This conversation is not syncing: pi-sync did not attach it\. Try again\.$/));
    await assert.rejects(attachDetached("c", detached, async () => { throw new Error("The synchronization server could not be reached."); }, { listed, bound: () => new Set(["c"]) }),
      refused(/not syncing: The synchronization server could not be reached\. Try again\./));
    ran = 0;
    await assert.rejects(attachDetached("c", detached, attach, { listed: async () => { throw new Error("timeout"); }, bound: () => new Set() }), refused(/the sync server did not answer \(timeout\)/));
    assert.equal(await attachDetached("other", detached, attach, { listed, bound: () => new Set() }), false, "one the sync server does not list stays local");
    assert.equal(ran, 0, "neither is attached");
    // A cleared marker with no binding is what a failed attach leaves: it is attached again, not taken for attached.
    assert.equal(await attachDetached("c", copyFacts(entries("e1", link("d1", true), link("d2", false))), attach, { listed, bound: () => new Set(["c"]) }), true);
    assert.equal(ran, 1);
    const never = async () => { throw new Error("must not be asked"); };
    assert.equal(await attachDetached("c", copyFacts(entries("e1", link("d1", true)), null, true), never, { listed: never }), false, "a bound copy needs nothing, and the sync server is not asked");
    assert.equal(await attachDetached("c", copyFacts(entries("e1")), never, { listed: never }), false);
    delete process.env.PI_SYNC_SERVER_URL;
    assert.equal(await attachDetached("c", detached, never, { listed: never }), false, "no sync server set");
  } finally {
    for (const [name, value] of [["PI_SYNC_SERVER_URL", previous.url], ["PI_WEB_HOME", previous.home]]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("sync words count the age the sync server's list already had on the worker", async () => {
  let hang = false;
  const fetchImpl = async (url, init) => {
    if (String(url).endsWith("/v1/workspaces")) return Response.json({ workspaces: [{ name: "ws-eco", repository: "project:eco", state: "running" }] });
    if (String(url).endsWith("/api/state")) {
      if (hang) await new Promise((resolve, reject) => init.signal?.addEventListener("abort", () => reject(init.signal.reason)));
      // The worker read the sync server's list 400 ms before it answered.
      return Response.json({ projects: [{ id: "pp-eco", sessions: [{ id: "s1", sync: "synced", children: [] }], closed: [] }], syncAge: 400 });
    }
    return new Response("{}", { status: 503 });
  };
  const remote = createRemoteWorkspaces({ url: "http://workspaced", hub: new EventHub(), fetchImpl, modelAuthSyncMs: 0, stateTimeoutMs: 20, stateLimitMs: 500, stateFreshMs: 600 });
  try {
    assert.equal((await remote.refresh()).projects[0].sessions[0].sync, "synced");
    hang = true;
    await pause(300);
    // The answer is 300 ms old and the list behind it 700 ms: over the limit, though the answer alone is not.
    assert.equal("sync" in (await remote.refresh()).projects[0].sessions[0], false);
  } finally { remote.stop(); }
});

test("after an open, or a worker's removal, what the worker answered before is not used", async () => {
  let workers = [{ name: "ws-eco", repository: "project:eco", state: "running" }];
  let listed = ["old"];
  const waiting = [];
  let asked = 0;
  const fetchImpl = async (url, init) => {
    const p = new URL(url).pathname;
    if (p === "/v1/workspaces") return Response.json({ workspaces: workers });
    if (p === "/v1/workspaces/ws-eco" && init?.method === "DELETE") return Response.json({ ok: true });
    if (p.endsWith("/api/state")) {
      const sessions = listed.map(id => ({ id, children: [] }));
      if (++asked > 1) await new Promise(resolve => waiting.push(resolve));
      return Response.json({ projects: [{ id: "pp-eco", sessions, closed: [] }] });
    }
    if (p.endsWith("/api/sessions/old/restore") && init?.method === "POST") return Response.json({ ok: true, restored: true });
    return new Response("{}", { status: 503 });
  };
  const remote = createRemoteWorkspaces({ url: "http://workspaced", hub: new EventHub(), fetchImpl, modelAuthSyncMs: 0, stateTimeoutMs: 20, stateLimitMs: 1_000 });
  const api = new Hono();
  registerRemoteRoutes(api, remote);
  const shown = async () => (await remote.refresh()).projects[0].sessions.map(s => s.id);
  try {
    assert.deepEqual(await shown(), ["old"]);
    // A request is out that will answer with a list from before the open.
    listed = ["stale"];
    assert.deepEqual(await shown(), ["old"]);
    listed = ["old", "opened"];
    assert.equal((await api.request("/sessions/old/restore", { method: "POST" })).status, 200);
    waiting.shift()();
    await pause(20);
    assert.deepEqual(await shown(), ["old"], "the answer asked for before the open is dropped; the kept snapshot shows until the next");
    waiting.shift()();
    await pause(20);
    assert.deepEqual(await shown(), ["old", "opened"]);

    // The worker is removed, and one of the same name comes back that has not answered yet.
    assert.equal((await api.request("/remote-workspaces/ws-eco", { method: "DELETE" })).status, 200);
    const [fresh] = (await remote.refresh()).projects;
    assert.deepEqual([fresh.id, fresh.pending], ["workspace:ws-eco", true], "nothing of the removed worker's sessions is shown");
  } finally { for (const answer of waiting) answer(); remote.stop(); }
});
