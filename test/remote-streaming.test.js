import test from "node:test";
import assert from "node:assert/strict";

import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://pi-web.test/" });
Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, customElements: dom.window.customElements });
const originalSetInterval = globalThis.setInterval;
globalThis.setInterval = () => ({ unref() {} });
const [{ store }, { applyEvent }] = await Promise.all([import("../public/js/store.js"), import("../public/js/api.js")]);
globalThis.setInterval = originalSetInterval;

test("a remote session that drops mid-turn stops looking like it runs", () => {
  applyEvent({ type: "remote_sessions", sessions: [{ id: "r1", streaming: true }, { id: "r2", streaming: true }] });
  assert.equal(store.state.transcripts.r1.streaming, true);
  applyEvent({ type: "remote_sessions", sessions: [{ id: "r2", streaming: true }] });
  assert.equal(store.state.transcripts.r1.streaming, false);
  assert.equal(store.state.transcripts.r2.streaming, true);
});

test("text streamed from a turn on another device survives reloads until the synced copy holds it, and is never shown twice", async () => {
  const { api, openTranscript } = await import("../public/js/api.js");
  const realTranscript = api.transcript;
  let snapshot = { records: [{ id: "u1", role: "user", text: "go" }], streaming: false, seq: 10 };
  api.transcript = async () => structuredClone(snapshot);
  const watch = (seq, type, data = {}) => applyEvent({ v: 1, seq, sessionId: "w1", type, watch: "laptop", ...data });
  const texts = () => store.state.transcripts.w1.records.filter(r => r.role !== "user").map(r => `${r.id}=${r.text ?? r.tool}`);
  try {
    await openTranscript("w1");
    watch(11, "message_start", { messageId: "a:u1", role: "assistant" });
    watch(12, "text_delta", { messageId: "a:u1", delta: "Look" });
    assert.equal(store.state.transcripts.w1.streaming, true);
    assert.equal(store.state.transcripts.w1.watch, "laptop");

    // A pulled step reloads the transcript mid-message: the text stays and goes on, and the turn still shows as running.
    snapshot = { ...snapshot, seq: 20 };
    await openTranscript("w1");
    assert.deepEqual(texts(), ["a:u1=Look"]);
    // An event buffered during the reload is numbered before the snapshot, which cannot hold it.
    applyEvent({ v: 1, seq: 13, sessionId: "w1", type: "text_delta", watch: "laptop", messageId: "a:u1", delta: "ing" }, true);
    // Even a live watched event numbered before the worker snapshot is still applied (and duplicates are ignored).
    watch(14, "text_delta", { messageId: "a:u1", delta: "." });
    watch(14, "text_delta", { messageId: "a:u1", delta: "dup" });
    watch(22, "message_end", { messageId: "a:u1" });
    watch(23, "tool_start", { toolId: "call-1", name: "bash", argsSummary: "ls" });
    assert.deepEqual(texts(), ["a:u1=Looking.", "call-1=bash"]);
    assert.equal(store.state.transcripts.w1.streaming, true);

    // The copy with the finished message arrives: it replaces the streamed text, and late events add nothing to it.
    snapshot = { records: [...snapshot.records, { id: "a:u1", role: "assistant", text: "Looking." }, { id: "call-1", role: "tool", tool: "bash", out: "" }], streaming: false, seq: 30 };
    await openTranscript("w1");
    watch(31, "text_delta", { messageId: "a:u1", delta: "ing." });
    assert.deepEqual(texts(), ["a:u1=Looking.", "call-1=bash"]);
    watch(32, "message_start", { messageId: "a:t1", role: "assistant" });
    watch(33, "text_delta", { messageId: "a:t1", delta: "Done." });

    // The turn ends before its last copy arrives: the reply stays, no longer running.
    watch(34, "turn_end", { ok: true });
    await new Promise(resolve => setTimeout(resolve, 20)); // the reload turn_end starts
    assert.equal(store.state.transcripts.w1.streaming, false);
    assert.equal(store.state.transcripts.w1.watch ?? null, null);
    assert.deepEqual(texts(), ["a:u1=Looking.", "call-1=bash", "a:t1=Done."]);
    snapshot = { ...snapshot, records: [...snapshot.records, { id: "a:t1", role: "assistant", text: "Done." }], seq: 40 };
    await openTranscript("w1");
    assert.deepEqual(texts(), ["a:u1=Looking.", "call-1=bash", "a:t1=Done."]);
    assert.equal(store.state.transcripts.w1.records.some(r => r.live), false);
  } finally {
    api.transcript = realTranscript;
  }
});

test("a remote transcript loaded mid-message holds its text so far, and the hub events after its seq finish it once", async () => {
  const { api, openTranscript } = await import("../public/js/api.js");
  const realTranscript = api.transcript;
  // As server/remote-sessions.js serves it: the unsaved message under its saved id, and the hub seq of the last event it holds.
  api.transcript = async () => ({ records: [{ id: "e2", role: "user", text: "hi" }, { id: "a:e2", role: "assistant", text: "Hello", streaming: true }], streaming: true, seq: 41 });
  const remote = (seq, type, data = {}) => applyEvent({ v: 1, seq, sessionId: "rs1", type, ...data });
  try {
    await openTranscript("rs1");
    remote(41, "text_delta", { messageId: "a:e2", delta: "lo" }); // already in the snapshot's text
    remote(42, "text_delta", { messageId: "a:e2", delta: "!" });
    remote(43, "message_end", { messageId: "a:e2" });
    const message = store.state.transcripts.rs1.records.find(r => r.id === "a:e2");
    assert.equal(message.text, "Hello!");
    assert.equal(message.streaming, undefined);
  } finally {
    api.transcript = realTranscript;
  }
});
