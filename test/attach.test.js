import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { createAttachHub } from "../server/attach.js";
import { Mirror } from "../server/attach-core.js";
import { EventHub } from "../server/events.js";
import { ExtensionUiHost } from "../server/extension-ui.js";
import { createRemoteWorkspaces, registerRemoteRoutes } from "../server/remote-workspaces.js";
import { register as registerAttach } from "../server/routes/attach.js";
import { err } from "../server/routes/shared.js";

function createFakeSupervisor(hub) {
  const rawListeners = new Set();
  const lifecycleListeners = new Set();
  const entries = [
    {
      type: "message",
      id: "e-user-1",
      parentId: null,
      message: { role: "user", content: [{ type: "text", text: "hi prime" }] },
    },
  ];
  const calls = [];
  const extensionUi = new ExtensionUiHost({ hub });
  const session = {
    sessionId: "sess-1",
    sessionName: "Secretary",
    model: { provider: "antigravity", id: "gemini-4-neon", name: "Gemini 4 Neon", contextWindow: 200000 },
    thinkingLevel: "medium",
    isStreaming: false,
    isCompacting: false,
    steeringMode: "one-at-a-time",
    followUpMode: "one-at-a-time",
    sessionManager: {
      getBranch: () => entries,
      getLeafId: () => entries.at(-1)?.id ?? null,
    },
    getSessionStats: () => ({
      sessionId: "sess-1",
      totalMessages: entries.length,
      tokens: { input: 50, output: 20, total: 70 },
      cost: 0.001,
    }),
  };
  const live = new Map([["sess-1", { session, cwd: "/remote/secretary" }]]);
  const sup = {
    live,
    extensionUi,
    calls,
    entries,
    onRawSessionEvent: fn => { rawListeners.add(fn); return () => rawListeners.delete(fn); },
    onSessionLifecycle: fn => { lifecycleListeners.add(fn); return () => lifecycleListeners.delete(fn); },
    emitRaw: (id, evt) => {
      const st = live.get(id);
      for (const fn of rawListeners) fn(id, evt, st);
    },
    emitLifecycle: (kind, id, info) => {
      for (const fn of lifecycleListeners) fn(kind, id, info);
    },
    attachSession: async id => {
      const st = live.get(id);
      if (!st) throw new Error(`unknown session ${id}`);
      return st;
    },
    meta: async id => (live.has(id) ? { id, cwd: "/remote/secretary", name: session.sessionName, model: "antigravity/gemini-4-neon", thinkingLevel: session.thinkingLevel } : null),
    context: async () => ({ window: 200000, used: 70, remaining: 199930, percent: 1, model: "antigravity/gemini-4-neon" }),
    commands: async () => [{ name: "compact", description: "Compact context", source: "builtin" }],
    listModels: async () => [{ provider: "antigravity", id: "gemini-4-neon", name: "Gemini 4 Neon" }],
    isStreaming: () => session.isStreaming,
    isCompacting: () => session.isCompacting,
    message: async (id, text, mode, images) => { calls.push({ fn: "message", id, text, mode, images }); },
    stop: async id => { calls.push({ fn: "stop", id }); },
    setModel: async (id, ref) => { calls.push({ fn: "setModel", id, ref }); hub.emit(id, "session_meta", { model: ref }); },
    setThinking: async (id, level) => { session.thinkingLevel = level; calls.push({ fn: "setThinking", id, level }); hub.emit(id, "session_meta", { thinkingLevel: level }); return { level }; },
    setName: async (id, name) => { session.sessionName = name; calls.push({ fn: "setName", id, name }); hub.emit(id, "session_meta", { name }); return name; },
    command: async (id, text, mode) => { calls.push({ fn: "command", id, text, mode }); return { action: "refresh" }; },
    fork: async (id, entryId, opts) => { calls.push({ fn: "fork", id, entryId, opts }); return { id: "sess-fork-2" }; },
  };
  return sup;
}

/** Incrementally parse SSE `data:` JSON frames from a Fetch Response body. */
async function readSseFrames(res, count, timeoutMs = 3000) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const frames = [];
  let buf = "";
  const deadline = Date.now() + timeoutMs;

  while (frames.length < count) {
    const remaining = Math.max(10, deadline - Date.now());
    const result = await Promise.race([
      reader.read(),
      new Promise((_, reject) => setTimeout(() => reject(new Error(`SSE read timed out after receiving ${frames.length}/${count} frames`)), remaining)),
    ]);
    if (result.done) break;
    buf += decoder.decode(result.value, { stream: true });
    let sep;
    while ((sep = buf.indexOf("\n\n")) !== -1) {
      const block = buf.slice(0, sep);
      buf = buf.slice(sep + 2);
      const dataLines = block
        .split("\n")
        .filter(l => l.startsWith("data:"))
        .map(l => l.slice(5).trimStart());
      if (dataLines.length) {
        frames.push(JSON.parse(dataLines.join("\n")));
      }
    }
  }
  return { frames, reader };
}

test("AttachHub hello snapshot, live streaming, since replay, reload epoch bump, and gone on sleep", async () => {
  const hub = new EventHub();
  const sup = createFakeSupervisor(hub);
  const attach = createAttachHub({ sup, hub, extensionUi: sup.extensionUi, maxEvents: 10 });

  // Seed an active ExtensionUiHost status and pending select dialog before client attaches.
  const uiCtx = sup.extensionUi.uiContext("sess-1");
  uiCtx.setStatus("sync", "connected");
  const dialogPromise = uiCtx.select("Pick option", ["alpha", "beta"]);

  const app = new Hono();
  const api = new Hono();
  registerAttach(api, { attach, streamSSE, err });
  app.route("/api", api);

  // 1. Unknown session returns 404
  const notFound = await app.fetch(new Request("http://local/api/sessions/nope/attach"));
  assert.equal(notFound.status, 404);

  // 2. Attach opens SSE stream and delivers authoritative hello snapshot
  const ctrl1 = new AbortController();
  const res1 = await app.fetch(new Request("http://local/api/sessions/sess-1/attach", { signal: ctrl1.signal }));
  assert.equal(res1.status, 200);
  assert.equal(res1.headers.get("x-accel-buffering"), "no");
  assert.match(res1.headers.get("content-type") || "", /text\/event-stream/);

  const { frames: initial, reader: reader1 } = await readSseFrames(res1, 1);
  const hello = initial[0];
  assert.equal(hello.t, "hello");
  assert.equal(hello.v, 1);
  assert.equal(hello.snapshot.entries.length, 1);
  assert.equal(hello.snapshot.ui.statuses.sync, "connected");
  assert.equal(hello.snapshot.ui.pending.length, 1);
  const reqId = hello.snapshot.ui.pending[0].id;

  const clientMirror = new Mirror();
  clientMirror.applyFrame(hello);

  // 3. Emit raw SDK events (including heavy partial snapshot that must be stripped)
  sup.emitRaw("sess-1", { type: "agent_start" });
  sup.emitRaw("sess-1", { type: "message_start", message: { role: "assistant", content: [], timestamp: 1 } });
  sup.emitRaw("sess-1", {
    type: "message_update",
    message: { role: "assistant", usage: { totalTokens: 12 }, content: [{ type: "text", text: "Hello" }] },
    assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Hello", partial: { huge: true } },
  });

  // Read the 3 live frames
  let nextFrames = [];
  let buf = "";
  const dec = new TextDecoder();
  while (nextFrames.length < 3) {
    const { value, done } = await reader1.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf("\n\n")) !== -1) {
      const blk = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const line = blk.split("\n").find(l => l.startsWith("data:"));
      if (line) nextFrames.push(JSON.parse(line.slice(5).trimStart()));
    }
  }
  assert.equal(nextFrames.length, 3);
  assert.equal("partial" in nextFrames[2].ev.assistantMessageEvent, false);
  for (const f of nextFrames) clientMirror.applyFrame(f);
  const lastSeq = nextFrames[2].seq;
  ctrl1.abort();
  await reader1.cancel().catch(() => {});

  // 4. While client is disconnected, emit another delta + answer dialog (first-answer-wins)
  sup.emitRaw("sess-1", {
    type: "message_update",
    message: { role: "assistant", usage: { totalTokens: 15 } },
    assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: " world!" },
  });

  const rpcAns1 = await app.fetch(new Request("http://local/api/sessions/sess-1/attach/rpc", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: "c1", type: "extension_ui_response", requestId: reqId, value: "alpha" }),
  }));
  const ans1Body = await rpcAns1.json();
  assert.equal(ans1Body.success, true);
  assert.equal(await dialogPromise, "alpha");

  // Duplicate answer from a second client is treated as benign first-answer-wins
  const rpcAns2 = await app.fetch(new Request("http://local/api/sessions/sess-1/attach/rpc", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: "c2", type: "extension_ui_response", requestId: reqId, value: "beta" }),
  }));
  const ans2Body = await rpcAns2.json();
  assert.equal(ans2Body.success, true);
  assert.equal(ans2Body.data.alreadyResolved, true);

  // 5. Reconnect with since=<epoch>-<lastSeq> -> replays missed delta + ui_done (NO hello!)
  const ctrl2 = new AbortController();
  const res2 = await app.fetch(new Request(`http://local/api/sessions/sess-1/attach?since=${encodeURIComponent(`${hello.epoch}-${lastSeq}`)}`, {
    signal: ctrl2.signal,
  }));
  const { frames: replayed, reader: reader2 } = await readSseFrames(res2, 2);
  assert.equal(replayed[0].t, "ev");
  assert.equal(replayed[0].ev.assistantMessageEvent.delta, " world!");
  assert.equal(replayed[1].t, "ui_done");
  assert.equal(replayed[1].id, reqId);
  for (const f of replayed) clientMirror.applyFrame(f);
  assert.equal(clientMirror.inflight.assistantMessage.content[0].text, "Hello world!");
  assert.equal(clientMirror.snapshot().ui.pending.length, 0);

  // 6. Reload bumps epoch and pushes fresh hello frame; disposed/quit emits gone:sleeping and closes stream
  sup.emitLifecycle("reloaded", "sess-1", sup.live.get("sess-1"));
  let reloadedHello = null;
  {
    let b = "";
    while (!reloadedHello) {
      const { value, done } = await reader2.read();
      if (done) break;
      b += dec.decode(value, { stream: true });
      let idx;
      while ((idx = b.indexOf("\n\n")) !== -1) {
        const blk = b.slice(0, idx);
        b = b.slice(idx + 2);
        const line = blk.split("\n").find(l => l.startsWith("data:"));
        if (line) reloadedHello = JSON.parse(line.slice(5).trimStart());
      }
    }
  }
  assert.equal(reloadedHello.t, "hello");
  assert.notEqual(reloadedHello.epoch, hello.epoch);

  sup.emitLifecycle("disposed", "sess-1", { reason: "quit" });
  let goneFrame = null;
  {
    let b = "";
    while (!goneFrame) {
      const { value, done } = await reader2.read();
      if (done) break;
      b += dec.decode(value, { stream: true });
      let idx;
      while ((idx = b.indexOf("\n\n")) !== -1) {
        const blk = b.slice(0, idx);
        b = b.slice(idx + 2);
        const line = blk.split("\n").find(l => l.startsWith("data:"));
        if (line) goneFrame = JSON.parse(line.slice(5).trimStart());
      }
    }
  }
  assert.equal(goneFrame.t, "gone");
  assert.equal(goneFrame.reason, "sleeping");
  ctrl2.abort();
  attach.closeAll("test_done");
});

test("Attach RPC dispatches prompt/steer/follow_up/abort/model/thinking/name/fork/get_entries", async () => {
  const hub = new EventHub();
  const sup = createFakeSupervisor(hub);
  const attach = createAttachHub({ sup, hub, extensionUi: sup.extensionUi });
  const app = new Hono();
  const api = new Hono();
  registerAttach(api, { attach, streamSSE, err });
  app.route("/api", api);

  const callRpc = async body => {
    const res = await app.fetch(new Request("http://local/api/sessions/sess-1/attach/rpc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }));
    assert.equal(res.status, 200);
    return res.json();
  };

  assert.equal((await callRpc({ id: "1", type: "prompt", message: "hello" })).success, true);
  assert.equal((await callRpc({ id: "2", type: "steer", message: "pivot" })).success, true);
  assert.equal((await callRpc({ id: "3", type: "follow_up", message: "next" })).success, true);
  assert.equal((await callRpc({ id: "4", type: "abort" })).success, true);
  assert.equal((await callRpc({ id: "5", type: "set_model", model: "anthropic/claude-opus-5-6" })).success, true);
  assert.equal((await callRpc({ id: "6", type: "set_thinking_level", level: "high" })).success, true);
  assert.equal((await callRpc({ id: "7", type: "set_session_name", name: "Renamed" })).success, true);
  const forked = await callRpc({ id: "8", type: "fork" });
  assert.equal(forked.success, true);
  assert.equal(forked.data.id, "sess-fork-2");
  const entriesRes = await callRpc({ id: "9", type: "get_entries" });
  assert.equal(entriesRes.success, true);
  assert.equal(entriesRes.data.entries.length, 1);

  const unsupported = await callRpc({ id: "10", type: "bogus_cmd" });
  assert.equal(unsupported.success, false);
  assert.equal(unsupported.code, "unsupported_command");

  assert.deepEqual(sup.calls.map(c => c.fn), [
    "message", "message", "message", "stop", "setModel", "setThinking", "setName", "fork",
  ]);
  assert.deepEqual(sup.calls.slice(0, 3).map(c => c.mode), ["prompt", "steer", "followUp"]);
  attach.closeAll("test_done");
});

test("remote.forward streams APv1 SSE unbuffered and triggers hub subscribe on attach/rpc", async () => {
  // Worker Hono app
  const workerHub = new EventHub();
  const workerSup = createFakeSupervisor(workerHub);
  const workerAttach = createAttachHub({ sup: workerSup, hub: workerHub, extensionUi: workerSup.extensionUi });
  const workerApp = new Hono();
  const workerApi = new Hono();
  registerAttach(workerApi, { attach: workerAttach, streamSSE, err });
  workerApi.get("/state", c => c.json({
    projects: [{ id: "p-sec", name: "secretary", sessions: [{ id: "sess-1", name: "Secretary" }] }],
    chats: [],
  }));
  let workerEventsSubscribed = 0;
  workerApi.get("/events", c => {
    workerEventsSubscribed++;
    return streamSSE(c, async stream => {
      await stream.write(": ok\n\n");
      await new Promise(resolve => { stream.onAbort(resolve); });
    });
  });
  workerApp.route("/api", workerApi);

  // Fake workspaced dispatch -> workerApp
  const fakeFetch = async (input, init) => {
    const u = new URL(typeof input === "string" ? input : input.url);
    if (u.pathname === "/v1/workspaces") {
      return new Response(JSON.stringify({
        workspaces: [{ name: "secretary", state: "running", repository: "bry-guy/secretary" }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    const match = u.pathname.match(/^\/v1\/workspaces\/secretary(\/api\/.*)$/);
    if (match) {
      const targetUrl = `http://worker.local${match[1]}${u.search}`;
      return workerApp.fetch(new Request(targetUrl, {
        method: init?.method || "GET",
        headers: init?.headers,
        body: init?.body,
        duplex: init?.body ? "half" : undefined,
        signal: init?.signal,
      }));
    }
    return new Response("not found", { status: 404 });
  };

  // Web Hono app with remote-workspaces forwarding
  const webHub = new EventHub();
  const remote = createRemoteWorkspaces({
    url: "http://workspaced.test",
    token: "tok",
    hub: webHub,
    fetchImpl: fakeFetch,
    refreshModelAuth: false,
  });
  await remote.refresh();

  const webApp = new Hono();
  const webApi = new Hono();
  registerRemoteRoutes(webApi, remote);
  webApp.route("/api", webApi);

  // Attach through web -> remote.forward -> worker SSE
  const ctrl = new AbortController();
  const res = await webApp.fetch(new Request("http://web.local/api/sessions/sess-1/attach", { signal: ctrl.signal }));
  assert.equal(res.status, 200);
  const { frames: [hello], reader } = await readSseFrames(res, 1);
  assert.equal(hello.t, "hello");
  assert.equal(hello.snapshot.state.sessionId, "sess-1");

  // Live event streams immediately without closing the response
  workerSup.emitRaw("sess-1", { type: "turn_start" });
  const dec = new TextDecoder();
  let live = null;
  let buf = "";
  while (!live) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf("\n\n")) !== -1) {
      const blk = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const line = blk.split("\n").find(l => l.startsWith("data:"));
      if (line) live = JSON.parse(line.slice(5).trimStart());
    }
  }
  assert.equal(live.t, "ev");
  assert.equal(live.ev.type, "turn_start");

  // Sending RPC through web triggers forward + worker dispatch
  const rpcRes = await webApp.fetch(new Request("http://web.local/api/sessions/sess-1/attach/rpc", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: "p1", type: "prompt", message: "via web forward" }),
  }));
  assert.equal(rpcRes.status, 200);
  assert.equal((await rpcRes.json()).success, true);
  assert.equal(workerSup.calls[0].text, "via web forward");
  assert.ok(workerEventsSubscribed >= 1, "expected web remote.forward to subscribe to worker /events");

  ctrl.abort();
  await reader.cancel().catch(() => {});
  remote.stop();
  workerAttach.closeAll("test_done");
});

test("vendored server/attach-core.js stays byte-identical to sibling pi-attach/core/attach-core.js when present", () => {
  const vendored = path.resolve(import.meta.dirname, "../server/attach-core.js");
  const sibling = path.resolve(import.meta.dirname, "../../../repos/pi-attach/core/attach-core.js");
  if (!fs.existsSync(sibling)) return;
  assert.equal(fs.readFileSync(vendored, "utf8"), fs.readFileSync(sibling, "utf8"));
});
