import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { Hono } from "hono";
import { createRemoteSessions, registerRemoteSessionRoutes } from "../server/remote-sessions.js";

function startFakeRelay() {
  const spawnCalls = [];
  const resumeCalls = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null;

    if (req.headers.authorization !== "Bearer remote-secret") {
      res.writeHead(401).end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/remote/sessions") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        sessions: [
          {
            sessionId: "live-tau-1",
            hostId: "h-1",
            device: "tau",
            cwd: "/home/pi/.pi/agent/pi-projects/pi-web-ecosystem",
            project: "pi-web-ecosystem",
            title: "Build tau",
            streaming: false,
            updatedAt: "2026-12-22T12:00:00.000Z",
          },
        ],
      }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/remote/machines") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        machines: [
          {
            hostId: "m-tau",
            device: "tau",
            capabilities: { history: true, spawn: true, resume: true },
            projects: [{ name: "pi-web-ecosystem", path: "/home/pi/.pi/agent/pi-projects/pi-web-ecosystem" }],
            updatedAt: "2026-12-22T12:00:00.000Z",
          },
        ],
      }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/remote/machines/tau/history") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        device: "tau",
        sessions: [
          {
            sessionId: "arch-1",
            device: "tau",
            cwd: "/home/pi/.pi/agent/pi-projects/pi-web-ecosystem",
            project: "pi-web-ecosystem",
            title: "Old session",
            updatedAt: "2026-12-21T10:00:00.000Z",
            messageCount: 4,
          },
          {
            sessionId: "live-tau-1",
            device: "tau",
            cwd: "/home/pi/.pi/agent/pi-projects/pi-web-ecosystem",
            project: "pi-web-ecosystem",
            title: "Build tau",
            updatedAt: "2026-12-22T12:00:00.000Z",
            messageCount: 2,
          },
        ],
      }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/remote/machines/tau/history/arch-1/transcript") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        sessionId: "arch-1",
        device: "tau",
        cwd: "/home/pi/.pi/agent/pi-projects/pi-web-ecosystem",
        project: "pi-web-ecosystem",
        title: "Old session",
        archived: true,
        entries: [
          { type: "message", id: "e1", parentId: null, timestamp: "2026-12-21T10:00:00.000Z", message: { role: "user", content: "Hello" } },
          { type: "message", id: "e2", parentId: "e1", timestamp: "2026-12-21T10:00:01.000Z", message: { role: "assistant", content: [{ type: "text", text: "Hi there" }] } },
        ],
      }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/remote/machines/tau/spawn") {
      spawnCalls.push(body);
      res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({
        ok: true,
        sessionId: "spawned-1",
        device: "tau",
        project: body.project || null,
        cwd: "/home/pi/.pi/agent/pi-projects/pi-web-ecosystem",
      }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/remote/machines/tau/resume") {
      resumeCalls.push(body);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        ok: true,
        sessionId: body.sessionId,
        device: "tau",
      }));
      return;
    }
    res.writeHead(404).end(JSON.stringify({ error: "not_found" }));
  });
  return new Promise(resolve => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        spawnCalls,
        resumeCalls,
        close: () => new Promise(r => server.close(r)),
      });
    });
  });
}

test("remote-sessions exposes machines, project metadata, history/transcript/spawn/resume, and Chat graduation", async t => {
  const relay = await startFakeRelay();
  t.after(() => relay.close());

  const emitted = [];
  const hub = {
    currentSeq: () => 5,
    emit: (sessionId, type, data) => emitted.push({ sessionId, type, data }),
  };
  const rs = createRemoteSessions({ baseUrl: relay.url, token: "remote-secret", hub });
  await rs.refresh();

  assert.equal(rs.list().length, 1);
  assert.equal(rs.list()[0].project, "pi-web-ecosystem");
  assert.equal(rs.listMachines().length, 1);
  assert.equal(rs.listMachines()[0].device, "tau");
  assert.equal(rs.listMachines()[0].capabilities.spawn, true);

  const api = new Hono();
  const fakeSup = {
    exportSession: async (id, fmt) => {
      assert.equal(id, "chat-1");
      assert.equal(fmt, "jsonl");
      return {
        body: [
          JSON.stringify({ type: "session", version: 3, id: "chat-1", cwd: "/data/chats" }),
          JSON.stringify({ type: "message", id: "m1", parentId: null, message: { role: "user", content: "Plan this" } }),
        ].join("\n"),
      };
    },
  };
  registerRemoteSessionRoutes(api, rs, { sup: fakeSup });

  // GET /machines
  const mRes = await api.request("/machines");
  assert.equal(mRes.status, 200);
  const mBody = await mRes.json();
  assert.equal(mBody.machines[0].device, "tau");

  // GET /machines/tau/history flags live vs archived
  const hRes = await api.request("/machines/tau/history?project=pi-web-ecosystem");
  assert.equal(hRes.status, 200);
  const hBody = await hRes.json();
  assert.equal(hBody.sessions.find(s => s.sessionId === "arch-1").live, false);
  assert.equal(hBody.sessions.find(s => s.sessionId === "live-tau-1").live, true);

  // GET /machines/tau/history/arch-1/transcript normalizes records
  const trRes = await api.request("/machines/tau/history/arch-1/transcript");
  assert.equal(trRes.status, 200);
  const trBody = await trRes.json();
  assert.equal(trBody.archived, true);
  assert.equal(trBody.records.length, 2);
  assert.equal(trBody.records[0].role, "user");
  assert.equal(trBody.records[1].text, "Hi there");

  // POST /machines/tau/spawn
  const spRes = await api.request("/machines/tau/spawn", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ project: "pi-web-ecosystem" }),
  });
  assert.equal(spRes.status, 201);

  // POST /machines/tau/resume
  const reRes = await api.request("/machines/tau/resume", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId: "arch-1" }),
  });
  assert.equal(reRes.status, 200);
  assert.equal(relay.resumeCalls[0].sessionId, "arch-1");

  // POST /chats/chat-1/continue-in-project exports JSONL and spawns on tau
  const gradRes = await api.request("/chats/chat-1/continue-in-project", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ device: "tau", project: "pi-web-ecosystem", label: "Plan this" }),
  });
  assert.equal(gradRes.status, 201);
  assert.equal(relay.spawnCalls.length, 2);
  assert.equal(relay.spawnCalls[1].project, "pi-web-ecosystem");
  assert.match(relay.spawnCalls[1].jsonl, /Plan this/);
});
