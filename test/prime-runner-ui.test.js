import test from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { createPrimeRunnerClient, registerPrimeRunnerRoutes } from "../server/prime-runner-client.js";

test("prime-runner proxy routes degrade cleanly when unconfigured and fall back to worker memory", async () => {
  const api = new Hono();
  const remote = {
    async workerGet(name, p) {
      if (name === "labrat" && p === "/memory") {
        return { status: 200, body: { configured: true, core: "# Core\nHealthy.", topics: [{ slug: "storage", summary: "PVCs" }], inboxCount: 2 } };
      }
      if (name === "labrat" && p === "/memory/topics/storage") {
        return { status: 200, body: { slug: "storage", content: "local-path" } };
      }
      return { status: 404, body: { error: "not_found" } };
    },
  };
  registerPrimeRunnerRoutes(api, { primeRunner: null, remote });

  const overview = await (await api.request("/prime-runner/overview")).json();
  assert.deepEqual(overview, { configured: false, primes: [], runs: [] });

  const runDenied = await api.request("/prime-runner/primes/labrat/run", { method: "POST" });
  assert.equal(runDenied.status, 503);

  const mem = await (await api.request("/prime-runner/primes/labrat/memory")).json();
  assert.equal(mem.configured, true);
  assert.equal(mem.inboxCount, 2);

  const topic = await (await api.request("/prime-runner/primes/labrat/memory/topics/storage")).json();
  assert.equal(topic.content, "local-path");

  assert.equal((await api.request("/prime-runner/primes/labrat/memory/topics/..%2Fcore")).status, 400);
});

test("prime-runner proxy routes forward overview, run, workflow, approve, reject, and consolidate", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push([init.method, url, init.body ? JSON.parse(init.body) : null]);
    if (url.endsWith("/v1/primes")) return new Response(JSON.stringify({ primes: [{ name: "labrat", workflows: [{ name: "fix-service" }] }] }), { status: 200 });
    if (url.includes("/v1/runs?")) return new Response(JSON.stringify({ runs: [{ run_id: "run_1", status: "waiting_approval" }] }), { status: 200 });
    return new Response(JSON.stringify({ ok: true, runId: "run_2" }), { status: 202 });
  };
  const primeRunner = createPrimeRunnerClient({ baseUrl: "http://prime-runner.internal:3160/", fetchImpl });
  const api = new Hono();
  registerPrimeRunnerRoutes(api, { primeRunner });

  const ov = await (await api.request("/prime-runner/overview?prime=labrat")).json();
  assert.equal(ov.configured, true);
  assert.equal(ov.primes[0].name, "labrat");
  assert.equal(ov.runs[0].run_id, "run_1");

  assert.equal((await api.request("/prime-runner/primes/labrat/run", { method: "POST" })).status, 202);
  assert.equal((await api.request("/prime-runner/primes/labrat/workflows/fix-service/run", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ input: { service: "qbittorrent" } }),
  })).status, 202);
  assert.equal((await api.request("/prime-runner/runs/run_1/approve", { method: "POST" })).status, 202);
  assert.equal((await api.request("/prime-runner/runs/run_1/reject", { method: "POST" })).status, 202);
  assert.equal((await api.request("/prime-runner/primes/labrat/consolidate", { method: "POST" })).status, 202);

  assert.ok(calls.some(([m, u]) => m === "POST" && u.endsWith("/v1/primes/labrat/run")));
  assert.ok(calls.some(([m, u]) => m === "POST" && u.endsWith("/v1/workflows/labrat/fix-service/run")));
  assert.ok(calls.some(([m, u]) => m === "POST" && u.endsWith("/v1/runs/run_1/approve")));
  assert.ok(calls.some(([m, u]) => m === "POST" && u.endsWith("/v1/runs/run_1/reject")));
  assert.ok(calls.some(([m, u]) => m === "POST" && u.endsWith("/v1/primes/labrat/consolidate")));
});
