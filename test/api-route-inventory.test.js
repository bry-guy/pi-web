import assert from "node:assert/strict";
import { test } from "node:test";
import { buildApi } from "../server/routes.js";

const routesBeforeA2 = [
  "GET /health",
  "GET /logs",
  "GET /state",
  "GET /models",
  "GET /providers",
  "GET /repository-sources",
  "GET /github/public-repos",
  "GET /github/repos",
  "POST /github/device-login",
  "GET /github/device-login/:id",
  "DELETE /github/device-login/:id",
  "POST /github/logout",
  "POST /providers/:id/login",
  "GET /auth-flows/:id",
  "POST /auth-flows/:id/input",
  "DELETE /auth-flows/:id",
  "POST /providers/:id/logout",
  "GET /events",
  "POST /sessions/:id/extension-ui/:requestId",
  "DELETE /sessions/:id/extension-ui/:requestId",
  "POST /chats",
  "POST /projects",
  "POST /projects/:id/fetch",
  "POST /projects/:id/sessions",
  "POST /sessions/:id/fork",
  "POST /sessions/:id/branch-context",
  "GET /projects/:id/files",
  "GET /projects/:id/file",
  "GET /sessions/:id/commands",
  "POST /sessions/:id/command",
  "GET /sessions/:id/export",
  "POST /sessions/:id/message",
  "POST /sessions/:id/stop",
  "GET /sessions/:id/transcript",
  "GET /sessions/:id/meta",
  "POST /sessions/:id/model",
  "GET /sessions/:id/context",
  "GET /sessions/:id/thinking",
  "POST /sessions/:id/thinking",
  "POST /sessions/:id/name",
  "POST /sessions/:id/worktree",
  "POST /sessions/:id/switch",
  "POST /sessions/:id/pull",
  "GET /sessions/:id/push-preview",
  "POST /sessions/:id/push",
  "POST /sessions/:id/merge-local",
  "POST /sessions/:id/merge",
  "POST /sessions/:id/hooks/:name",
  "POST /sessions/:id/bang",
  "POST /sessions/:id/close",
  "DELETE /projects/:id/branches/:branch",
  "POST /settings",
];

test("buildApi route inventory removes only the retired routes", () => {
  const retiredRoutes = ["POST /sessions/:id/merge", "GET /providers", "GET /repository-sources", "POST /sessions/:id/worktree", "POST /sessions/:id/switch"];
  assert.equal(routesBeforeA2.length, 52);
  for (const route of retiredRoutes) assert.equal(routesBeforeA2.filter(item => item === route).length, 1, route);

  const api = buildApi({});
  const routesAfterA2 = api.routes.map(({ method, path }) => `${method} ${path}`);
  const addedSince = ["GET /usage", "ALL /sessions/:id/message", "ALL /sessions/:id/extension-ui/:requestId", "ALL /roles/runs/:id", "GET /push", "PUT /push/device", "DELETE /push/device", "POST /push/presence", "POST /push/test", "POST /pi/reload", "GET /sessions/:id/attach", "POST /sessions/:id/attach/rpc", "GET /sessions/:id/file", "GET /sessions/:id/history", "POST /sessions/:id/restore", "POST /projects/:id/end-idle", "DELETE /projects/:id", "POST /sessions/:id/queue/clear", "POST /sessions/:id/note", "POST /sessions/:id/delete", "GET /follow-ups", "POST /follow-ups/ack", "GET /memory", "GET /memory/topics/:slug", "GET /prime-runner/overview", "POST /prime-runner/primes/:name/run", "POST /prime-runner/primes/:name/workflows/:workflow/run", "POST /prime-runner/primes/:name/consolidate", "POST /prime-runner/runs/:id/approve", "POST /prime-runner/runs/:id/reject", "POST /prime-runner/runs/:id/cancel", "GET /prime-runner/primes/:name/memory", "GET /prime-runner/primes/:name/memory/topics/:slug", "GET /prime-runner/asks", "POST /prime-runner/asks/:id/decide", "POST /prime-runner/asks/:id/dismiss", "GET /mem/briefs", "GET /mem/briefs/:sessionId", "GET /mem/search", "GET /mem/turns/:turnId", "GET /inbox/todos", "PUT /inbox/todos/:id", "DELETE /inbox/todos/:id", "GET /diagnostics"];
  assert.deepEqual(routesAfterA2.filter(route => !addedSince.includes(route)), routesBeforeA2.filter(route => !retiredRoutes.includes(route)));
  assert.equal(routesAfterA2.length, routesBeforeA2.length - retiredRoutes.length + addedSince.length);
});

test("POST /pi/reload reloads Pi configuration and refuses while a turn is running", async () => {
  let busy = true;
  const sup = { reloadPiConfiguration: async () => {
    if (busy) throw Object.assign(new Error("pi_configuration_busy"), { code: "pi_configuration_busy" });
    return { profile: { status: "none" } };
  } };
  const api = buildApi(sup);
  const refused = await api.request("/pi/reload", { method: "POST" });
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).error, "pi_configuration_busy");
  busy = false;
  const ok = await api.request("/pi/reload", { method: "POST" });
  assert.equal(ok.status, 200);
  assert.deepEqual((await ok.json()).piConfiguration, { profile: { status: "none" } });
});
