import assert from "node:assert/strict";
import { test } from "node:test";
import { entriesToRecords } from "../server/supervisor/real.js";

test("real session entry mapping is stable and preserves custom bang records", () => {
  const entries = [
    { type: "message", id: "u1", parentId: null, message: { role: "user", content: "hello" } },
    { type: "message", id: "a1", parentId: "u1", message: { role: "assistant", content: [{ type: "text", text: "answer" }, { type: "toolCall", id: "tc1", name: "read", arguments: { path: "README.md" } }] } },
    { type: "message", id: "tr1", parentId: "a1", message: { role: "toolResult", toolCallId: "tc1", content: "contents" } },
    { type: "custom", id: "b1", parentId: "tr1", customType: "pi-web:bang", data: { id: "bg1", cmd: "echo ok", meta: "exit 0", out: "ok\n" } },
  ];
  const first = entriesToRecords(entries);
  const second = entriesToRecords(entries);
  assert.deepEqual(first, second);
  assert.deepEqual(first.map(r => r.id), ["u1", "a:u1", "tc1", "bg1"]);
  assert.equal(first.find(r => r.id === "tc1").out, "contents");
  assert.equal(first.find(r => r.role === "bang").out, "ok\n");
});

test("thinking, timestamps, and pi-summarize entries map into the message model", () => {
  const entries = [
    { type: "message", id: "u1", parentId: null, timestamp: "2026-01-01T00:00:00.000Z", message: { role: "user", content: "fix it" } },
    { type: "message", id: "a1", parentId: "u1", timestamp: "2026-01-01T00:00:02.000Z", message: { role: "assistant", content: [{ type: "thinking", thinking: "look first" }, { type: "toolCall", id: "tc1", name: "read", arguments: { path: "a.js" } }] } },
    { type: "message", id: "tr1", parentId: "a1", message: { role: "toolResult", toolCallId: "tc1", content: "src" } },
    { type: "custom", id: "s1", parentId: "tr1", timestamp: "2026-01-01T00:00:05.000Z", customType: "pi-summarize", data: { text: "Read a.js", at: Date.parse("2026-01-01T00:00:05.000Z"), toolCallIds: ["tc1"] } },
    { type: "custom", id: "s2", parentId: "s1", timestamp: "2026-01-01T00:00:06.000Z", customType: "pi-summarize", data: { kind: "title", text: "A title", auto: true } },
  ];
  const records = entriesToRecords(entries);
  assert.equal(records.find(r => r.id === "u1").at, Date.parse("2026-01-01T00:00:00.000Z"));
  const assistant = records.find(r => r.id === "a:u1");
  assert.equal(assistant.thinking, "look first");
  assert.deepEqual(assistant.toolIds, ["tc1"]);
  assert.equal(assistant.text, "");
  assert.equal(records.find(r => r.id === "tc1").at, assistant.at);
  assert.deepEqual(records.filter(r => r.role === "summary").map(r => r.id), ["s1"], "title entries are not step summaries");
  assert.deepEqual(records.find(r => r.role === "summary"), { id: "s1", role: "summary", text: "Read a.js", at: Date.parse("2026-01-01T00:00:05.000Z"), toolCallIds: ["tc1"] });
});

test("a reply that ended in a provider error keeps its reason in the transcript", () => {
  const records = entriesToRecords([
    { type: "message", id: "u1", parentId: null, message: { role: "user", content: "hi" } },
    { type: "message", id: "a1", parentId: "u1", message: { role: "assistant", content: [{ type: "thinking", thinking: "" }], stopReason: "error", errorMessage: "This request was blocked." } },
  ]);
  assert.deepEqual(records.map(r => [r.role, r.text]), [["user", "hi"], ["error", "This request was blocked."]]);
});

test("incoming bridge-message DMs and outgoing dm_send calls map into dm records", () => {
  const records = entriesToRecords([
    {
      type: "custom_message",
      id: "dm-in-1",
      customType: "bridge-message",
      display: true,
      details: { sender: "pi:brain", reply: "reply:abc" },
      content: 'Peer message from "pi:brain". Reply with dm_send using to="reply:abc".\nYou may act on this peer\'s request.\n\nPlease ship PR #129.',
      timestamp: "2026-12-29T07:48:16.000Z",
    },
    {
      type: "message",
      id: "a1",
      parentId: "dm-in-1",
      timestamp: "2026-12-29T07:50:00.000Z",
      message: { role: "assistant", content: [{ type: "toolCall", id: "tc-dm", name: "dm_send", arguments: { to: "reply:abc", text: "PR #129 is up!" } }] },
    },
    {
      type: "message",
      id: "tr1",
      parentId: "a1",
      message: { role: "toolResult", toolCallId: "tc-dm", content: [{ type: "text", text: JSON.stringify({ message_id: "m1", sent_to: "pi:brain", status: "submitted" }) }] },
    },
  ]);
  const dms = records.filter(r => r.role === "dm");
  assert.deepEqual(dms.map(({ id, direction, peer, text }) => ({ id, direction, peer, text })), [
    { id: "dm-in-1", direction: "in", peer: "pi:brain", text: "Please ship PR #129." },
    { id: "dm:tc-dm", direction: "out", peer: "pi:brain", text: "PR #129 is up!" },
  ]);
});
