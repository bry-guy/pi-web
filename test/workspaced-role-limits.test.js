import test from "node:test";
import assert from "node:assert/strict";
import { createLifecycle } from "../workspaced/lifecycle.js";

const limit = 2 * 60 * 60_000;

function fixture({ maxAwake = 0, readySince, unavailable = false } = {}) {
  let clock = 0;
  const stopped = [];
  const role = { name: "role", grant: "infra", state: "running", readySince };
  const prime = { name: "prime", grant: "labrat", state: "running" };
  const workers = [role, prime];
  const lifecycle = createLifecycle({
    provider: {
      list: async () => workers,
      upstream: name => `http://${name}`,
      scale: async (name, replicas) => {
        assert.equal(replicas, 0);
        stopped.push(name);
        workers.find(w => w.name === name).state = "sleeping";
      },
    },
    fetchImpl: async url => unavailable ? Response.error() : Response.json({ busy: url.startsWith("http://role/") }),
    isRole: w => w.grant === "infra",
    maxAwake, sweepMs: 0, now: () => clock, log: () => {},
  });
  return { role, stopped, sweep: async time => { clock = time; await lifecycle.sweep(); } };
}

test("the awake target skips a busy role but its two-hour deadline does not", async () => {
  const { sweep, stopped } = fixture({ maxAwake: 1 });
  await sweep(0);
  await sweep(limit - 1);
  assert.deepEqual(stopped, ["prime"]);
  await sweep(limit);
  assert.deepEqual(stopped, ["prime", "role"]);
});

test("the awake target does not treat a failed health check as idle", async () => {
  const { sweep, stopped } = fixture({ maxAwake: 1, unavailable: true });
  await sweep(0);
  assert.deepEqual(stopped, []);
});

test("sleep resets a role's deadline; the prime has none", async () => {
  const { sweep, role, stopped } = fixture();
  await sweep(0);
  role.state = "sleeping";
  await sweep(1);
  role.state = "running";
  await sweep(limit);
  await sweep(2 * limit - 1);
  assert.deepEqual(stopped, []);
  await sweep(2 * limit);
  assert.deepEqual(stopped, ["role"]);
});

test("a workspaced restart uses the existing Ready transition when available", async () => {
  const { sweep, stopped } = fixture({ readySince: 100 });
  await sweep(limit + 100);
  assert.deepEqual(stopped, ["role"]);
});
