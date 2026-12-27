import assert from "node:assert/strict";
import { test } from "node:test";
import { createUsage, mergeProviders } from "../server/usage.js";

const row = (id, accountKey, updatedAt, more = {}) => ({ id, name: id, accountKey, updatedAt, windows: [], ...more });
const ready = (...providers) => ({ status: 200, body: { installed: true, state: "ready", providers } });

test("an account signed in on several machines is one row: the newest report that worked", () => {
  const merged = mergeProviders([
    { providers: [row("claude", "a", "2026-01-01T00:00:00Z"), row("codex", "c", "2026-01-01T00:00:00Z")] },
    { providers: [row("claude", "a", "2026-01-02T00:00:00Z"), row("claude", "b", "2026-01-01T00:00:00Z")] },
    { providers: [row("codex", "c", "2026-01-03T00:00:00Z", { error: "expired" }), row("claude", undefined, "2025-01-01T00:00:00Z")] },
  ]);
  assert.deepEqual(merged.map(p => [p.id, p.accountKey, p.updatedAt.slice(0, 10), p.error]), [
    ["claude", "a", "2026-01-02", undefined], ["codex", "c", "2026-01-01", undefined], ["claude", "b", "2026-01-01", undefined],
  ]);
});

test("usage asks this server and one session per machine, and survives those that cannot answer", async () => {
  const asked = [];
  const remoteSessions = {
    list: () => [{ id: "t1", device: "tau" }, { id: "t2", device: "tau" }, { id: "old", device: "old" }, { id: "gone", device: "gone" }, { id: "slow", device: "slow" }],
    message: async (id, payload) => {
      asked.push([id, payload]);
      if (id === "old") return { status: 400, body: { error: "empty_message" } };
      if (id === "gone") throw new Error("offline");
      if (id === "slow") return new Promise(() => {});
      return ready(row("antigravity", "g", "2026-01-01T00:00:00Z"));
    },
  };
  const refreshes = [];
  const usage = createUsage({ remoteSessions, machineWaitMs: 20, own: { report: async refresh => { refreshes.push(refresh); return ready(row("claude", "a", "2026-01-01T00:00:00Z")); } } });
  const report = await usage(true);
  assert.deepEqual(report.providers.map(p => p.id), ["claude", "antigravity"]);
  assert.equal(report.state, "checking", "the slow machine is worth asking again");
  assert.deepEqual(asked.map(([id]) => id), ["t2", "old", "gone", "slow"]);
  assert.ok(asked.every(([, payload]) => payload.op === "usage" && payload.refresh === true));
  assert.deepEqual(refreshes, [true]);
  const none = await createUsage({ remoteSessions: null, own: { report: async () => ({ status: 200, body: { installed: false } }) } })();
  assert.deepEqual(none, { state: "ready", installed: false, providers: [] });
});
