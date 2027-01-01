import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { Hono } from "hono";
import { EventHub } from "../server/events.js";
import { createRemoteSessions, registerRemoteSessionRoutes, remoteSessionsFromEnv } from "../server/remote-sessions.js";
import { workerEnv } from "../workspaced/manifests.js";

function startFakeRelay(token = "ctrl-tok") {
  const sseClients = new Set();
  let sessions = [];
  const posted = [];
  const resumedFrom = []; // Last-Event-ID of each events connection
  let afterTranscript = () => {};
  let transcriptBody = {
    sessionId: "r-1",
    device: "macbook",
    cwd: "/Users/brain",
    title: "Home scratch",
    model: "anthropic/claude-opus",
    streaming: false,
    entries: [
      { type: "message", id: "e1", parentId: null, timestamp: "2026-01-01T00:00:01Z", message: { role: "user", content: "hello" } },
      { type: "message", id: "e2", parentId: "e1", timestamp: "2026-01-01T00:00:02Z", message: { role: "assistant", content: [{ type: "text", text: "world" }] } },
    ],
  };

  const server = http.createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401).end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    const url = new URL(req.url, "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/v1/remote/events") {
      resumedFrom.push(req.headers["last-event-id"] || "");
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      res.write(`event: sessions\ndata: ${JSON.stringify({ sessions })}\n\n`);
      sseClients.add(res);
      req.on("close", () => sseClients.delete(res));
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/remote/sessions") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ sessions }));
      return;
    }
    if (req.method === "GET" && url.pathname.endsWith("/transcript")) {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(transcriptBody));
      afterTranscript();
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
    posted.push({ method: req.method, path: url.pathname, body });
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
  });

  return new Promise(resolve => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        posted,
        resumedFrom,
        connected: () => sseClients.size > 0,
        setTranscript(body, after = () => {}) {
          transcriptBody = body;
          afterTranscript = after;
        },
        dropStreams() {
          for (const c of sseClients) c.end();
          sseClients.clear();
        },
        setSessions(next) {
          sessions = next;
          const frame = `event: sessions\ndata: ${JSON.stringify({ sessions })}\n\n`;
          for (const c of sseClients) c.write(frame);
        },
        emitEvent(sessionId, event, extra = {}, id = "") {
          const frame = `${id ? `id: ${id}\n` : ""}event: session_event\ndata: ${JSON.stringify({ sessionId, event, ...extra })}\n\n`;
          for (const c of sseClients) c.write(frame);
        },
        close() {
          for (const c of sseClients) c.end();
          return new Promise(r => server.close(r));
        },
      });
    });
  });
}

test("workerEnv pins PI_SYNC_REMOTE_CONTROL=off and omits retired PI_SYNC_ALL_SESSIONS", () => {
  const env = Object.fromEntries(workerEnv({ name: "chats", repository: null }).map(e => [e.name, e.value]));
  assert.equal(env.PI_SYNC_ALL_SESSIONS, undefined);
  assert.equal(env.PI_SYNC_REMOTE_CONTROL, "off");
  assert.equal(remoteSessionsFromEnv({ PI_SYNC_SERVER_URL: "http://example.invalid" }), null);
});

test("remote sessions adapter streams SSE events, serves transcripts, answers questions, and fails closed when offline", async () => {
  const relay = await startFakeRelay("ctrl-tok");
  const hub = new EventHub();
  const hubFrames = [];
  hub.addClient(frame => { if (frame.startsWith("id:")) hubFrames.push(JSON.parse(frame.split("\ndata: ")[1])); });

  const rs = createRemoteSessions({
    baseUrl: relay.url,
    token: "ctrl-tok",
    hub,
    log: () => {},
  });
  const app = new Hono();
  registerRemoteSessionRoutes(app, rs);
  app.all("*", c => c.json({ fallback: true }, 404));

  relay.setSessions([{
    sessionId: "r-1",
    hostId: "h-1",
    device: "macbook",
    cwd: "/Users/brain",
    title: "Home scratch",
    model: "antigravity/gemini-4-neon",
    thinkingLevel: "xhigh",
    thinkingLevels: ["off", "low", "medium", "high", "xhigh"],
    context: { window: 200000, used: 50000, remaining: 150000, percent: 25, input: 10000, cacheRead: 40000, cacheWrite: 0, model: "antigravity/gemini-4-neon" },
    streaming: false,
  }]);
  rs.start();

  try {
    for (let i = 0; i < 40 && !rs.owns("r-1"); i++) await new Promise(r => setTimeout(r, 15));
    assert.equal(rs.owns("r-1"), true);
    assert.equal(rs.list()[0].cwdShort, "~");

    // Context and thinking endpoints reflect live laptop metadata.
    const ctxRes = await app.request("/sessions/r-1/context");
    assert.equal(ctxRes.status, 200);
    assert.equal((await ctxRes.json()).percent, 25);
    const thinkRes = await app.request("/sessions/r-1/thinking");
    assert.equal(thinkRes.status, 200);
    assert.equal((await thinkRes.json()).level, "xhigh");
    const setThink = await app.request("/sessions/r-1/thinking", { method: "POST", body: JSON.stringify({ level: "high" }) });
    assert.equal(setThink.status, 200);
    const setModel = await app.request("/sessions/r-1/model", { method: "POST", body: JSON.stringify({ model: "anthropic/claude-opus-5-5" }) });
    assert.equal(setModel.status, 200);
    assert.equal(relay.posted.some(p => p.path === "/v1/remote/sessions/r-1/thinking" && p.body.level === "high"), true);
    assert.equal(relay.posted.some(p => p.path === "/v1/remote/sessions/r-1/model" && p.body.model === "anthropic/claude-opus-5-5"), true);

    // Transcript converts Pi JSONL entries into web transcript records.
    const tRes = await app.request("/sessions/r-1/transcript");
    assert.equal(tRes.status, 200);
    const tBody = await tRes.json();
    assert.equal(tBody.records.length, 2);
    assert.equal(tBody.records[0].role, "user");
    assert.equal(tBody.records[1].text, "world");
    assert.equal(tBody.remote.device, "macbook");

    // Non-remote sessions pass through to next().
    const miss = await app.request("/sessions/other/transcript");
    assert.equal(miss.status, 404);
    assert.equal((await miss.json()).fallback, true);

    // Message + stop forward to relay.
    const mRes = await app.request("/sessions/r-1/message", { method: "POST", body: JSON.stringify({ text: "ping", clientMessageId: "c1" }) });
    assert.equal(mRes.status, 200);
    const sRes = await app.request("/sessions/r-1/stop", { method: "POST" });
    assert.equal(sRes.status, 200);
    assert.equal(relay.posted.some(p => p.path === "/v1/remote/sessions/r-1/message" && p.body.text === "ping"), true);
    assert.equal(relay.posted.some(p => p.path === "/v1/remote/sessions/r-1/stop"), true);

    // Slash commands ride the message route with an op, so the relay needs no new action.
    const cList = await app.request("/sessions/r-1/commands");
    assert.equal(cList.status, 200);
    assert.deepEqual((await cList.json()).commands.map(command => command.name), ["login"]);
    const cRun = await app.request("/sessions/r-1/command", { method: "POST", body: JSON.stringify({ text: "/reload", mode: "prompt" }) });
    assert.equal(cRun.status, 200);
    assert.equal(relay.posted.some(p => p.path === "/v1/remote/sessions/r-1/message" && p.body.op === "commands"), true);
    assert.equal(relay.posted.some(p => p.path === "/v1/remote/sessions/r-1/message" && p.body.op === "command" && p.body.text === "/reload"), true);
    const cBad = await app.request("/sessions/r-1/command", { method: "POST", body: JSON.stringify({ text: "reload" }) });
    assert.equal(cBad.status, 400);

    // The model list rides the message route too; other sessions pass through.
    const mList = await app.request("/sessions/r-1/models");
    assert.equal(mList.status, 200);
    assert.deepEqual((await mList.json()).models, []);
    assert.equal(relay.posted.some(p => p.path === "/v1/remote/sessions/r-1/message" && p.body.op === "models"), true);
    assert.equal((await app.request("/sessions/other/models")).status, 404);

    // Streaming events flow onto the hub, including pi-summarize live working & summary lines.
    relay.emitEvent("r-1", { type: "turn_start" });
    relay.emitEvent("r-1", { type: "working_message", message: "Inspecting remote routes…" });
    relay.emitEvent("r-1", {
      type: "summary",
      entry: { id: "sum-1", type: "custom", customType: "pi-summarize", data: { kind: "activity", text: "Inspecting remote routes…", toolCallIds: ["t1"] } },
    });
    relay.emitEvent("r-1", { type: "notify", message: "engine: acp", level: "info" });
    relay.emitEvent("r-1", { type: "queue_update", steering: ["also check tests"], followUp: [] });
    relay.emitEvent("r-1", { type: "message_start", role: "assistant" });
    relay.emitEvent("r-1", { type: "text_delta", delta: "hi!" });
    relay.emitEvent("r-1", { type: "message_end", role: "assistant" });
    relay.emitEvent("r-1", { type: "turn_end", ok: true });
    for (let i = 0; i < 40 && !hubFrames.some(f => f.type === "turn_end"); i++) await new Promise(r => setTimeout(r, 15));
    assert.equal(hubFrames.some(f => f.type === "extension_ui_working" && f.message === "Inspecting remote routes…"), true);
    assert.equal(hubFrames.some(f => f.type === "summary" && f.record?.text === "Inspecting remote routes…"), true);
    assert.equal(hubFrames.some(f => f.type === "text_delta" && f.delta === "hi!"), true);
    assert.equal(hubFrames.some(f => f.type === "extension_ui_notify" && f.message === "engine: acp"), true);
    assert.deepEqual(hubFrames.find(f => f.type === "queue_update")?.steering, ["also check tests"]);

    // Ask-user questionnaire stepper walks select + custom input, then submits rpiv answers.
    relay.emitEvent("r-1", {
      type: "ask_user_prompt",
      toolCallId: "tc-1",
      questions: [
        { question: "Pick one?", header: "One", multiSelect: false, options: [{ label: "Alpha", description: "" }, { label: "Beta", description: "" }] },
        { question: "Why?", header: "Two", multiSelect: false, options: [{ label: "Fast", description: "" }] },
      ],
    });
    for (let i = 0; i < 40 && !hubFrames.some(f => f.type === "extension_ui_request"); i++) await new Promise(r => setTimeout(r, 15));
    const q1 = hubFrames.findLast(f => f.type === "extension_ui_request");
    assert.equal(q1.method, "select");
    const a1 = await app.request(`/sessions/r-1/extension-ui/${q1.requestId}`, { method: "POST", body: JSON.stringify({ value: "Beta" }) });
    assert.equal(a1.status, 200);
    const q2 = hubFrames.findLast(f => f.type === "extension_ui_request");
    assert.notEqual(q2.requestId, q1.requestId);
    // Choose "Type something…" then provide custom text.
    await app.request(`/sessions/r-1/extension-ui/${q2.requestId}`, { method: "POST", body: JSON.stringify({ value: "Type something…" }) });
    const q2Custom = hubFrames.findLast(f => f.type === "extension_ui_request");
    assert.equal(q2Custom.method, "input");
    const a2 = await app.request(`/sessions/r-1/extension-ui/${q2Custom.requestId}`, { method: "POST", body: JSON.stringify({ value: "because it is simpler" }) });
    assert.equal(a2.status, 200);
    const submitted = relay.posted.find(p => p.path === "/v1/remote/sessions/r-1/extension-ui/tc-1");
    assert.deepEqual(submitted?.body, {
      toolCallId: "tc-1",
      answers: [
        { questionIndex: 0, optionIndexes: [1] },
        { questionIndex: 1, text: "because it is simpler" },
      ],
    });

    // Close forwards to relay and drops session from live + known on 200.
    const cRes = await app.request("/sessions/r-1/close", { method: "POST" });
    assert.equal(cRes.status, 200);
    assert.equal(relay.posted.some(p => p.path === "/v1/remote/sessions/r-1/close"), true);
    assert.equal(rs.owns("r-1"), false);
    assert.equal(rs.wasKnown("r-1"), false);

    // Re-register to verify offline refusal after disconnect.
    relay.setSessions([
      {
        sessionId: "r-1",
        hostId: "h-1",
        device: "macbook",
        cwd: "/Users/brain",
        title: "Scratch",
        model: "anthropic/claude-opus-4-6",
        streaming: false,
      },
    ]);
    for (let i = 0; i < 40 && !rs.owns("r-1"); i++) await new Promise(r => setTimeout(r, 15));
    // When host disconnects, session returns 503 host_offline (never queued).
    relay.setSessions([]);
    for (let i = 0; i < 40 && rs.owns("r-1"); i++) await new Promise(r => setTimeout(r, 15));
    const offlineMsg = await app.request("/sessions/r-1/message", { method: "POST", body: JSON.stringify({ text: "late" }) });
    assert.equal(offlineMsg.status, 503);
    assert.equal((await offlineMsg.json()).error, "host_offline");
  } finally {
    rs.stop();
    await relay.close();
  }
});

test("numbered relay events line up with a transcript, resume after a reconnect, and a lost one reloads", async () => {
  const relay = await startFakeRelay("ctrl-tok");
  const hub = new EventHub();
  const frames = [];
  hub.addClient(frame => { if (frame.startsWith("id:")) frames.push(JSON.parse(frame.split("\ndata: ")[1])); });
  const rs = createRemoteSessions({ baseUrl: relay.url, token: "ctrl-tok", hub, log: () => {} });
  const app = new Hono();
  registerRemoteSessionRoutes(app, rs);
  const settle = async check => { for (let i = 0; i < 150 && !check(); i++) await new Promise(r => setTimeout(r, 15)); };
  let pos = 0;
  const send = (seq, event, epoch = "e1") => relay.emitEvent("r-1", event, { epoch, seq }, `relay-${++pos}`);
  const deltas = () => frames.filter(f => f.type === "text_delta").map(f => f.delta);

  // The relay already passed events 1-2 of this host before web connected.
  relay.setSessions([{ sessionId: "r-1", hostId: "h-1", device: "mac", cwd: "/w", streaming: true, epoch: "e1", seq: 2 }]);
  rs.start();
  try {
    await settle(() => rs.owns("r-1") && relay.connected());
    send(3, { type: "turn_start" });
    send(4, { type: "message_start", role: "assistant", parentId: "e2" });
    send(5, { type: "text_delta", delta: "Hel" });
    await settle(() => deltas().includes("Hel"));
    assert.equal(frames.find(f => f.type === "message_start").messageId, "a:e2");

    // The transcript holds events up to 6; event 6 reaches web's stream only after the transcript does.
    relay.setTranscript({
      device: "mac", cwd: "/w", streaming: true, epoch: "e1", seq: 6,
      entries: [{ type: "message", id: "e2", parentId: null, timestamp: "2026-01-01T00:00:01Z", message: { role: "user", content: "hi" } }],
      streamingMessage: { seq: 4, parentId: "e2", text: "Hello", thinking: "" },
    }, () => setTimeout(() => { send(6, { type: "text_delta", delta: "lo" }); send(7, { type: "text_delta", delta: "!" }); }, 60));
    const snap = await (await app.request("/sessions/r-1/transcript")).json();
    await settle(() => deltas().includes("!"));
    const at = delta => frames.find(f => f.type === "text_delta" && f.delta === delta).seq;
    // The browser drops hub events numbered up to the snapshot's: "lo" is in the transcript's text, "!" is not.
    assert.equal(snap.seq, at("lo"));
    assert.ok(at("!") > snap.seq);
    assert.deepEqual(snap.records.map(r => [r.id, r.text ?? null, !!r.streaming]), [["e2", "hi", false], ["a:e2", "Hello", true]]);

    // A replayed event is applied once.
    send(7, { type: "text_delta", delta: "!" });
    // A missing number reloads the transcript, and the event still applies.
    send(9, { type: "text_delta", delta: "?" });
    await settle(() => deltas().includes("?"));
    assert.deepEqual(deltas(), ["Hel", "lo", "!", "?"]);
    const resync = frames.findIndex(f => f.type === "events_resync" && f.sessionId === "r-1");
    assert.ok(resync >= 0 && resync < frames.findIndex(f => f.delta === "?"));

    // A reconnect resumes after the last event read.
    relay.dropStreams();
    await settle(() => relay.resumedFrom.length === 2);
    assert.deepEqual(relay.resumedFrom, ["", `relay-${pos}`]);

    // A new host instance (another epoch) reloads too.
    await settle(() => relay.connected());
    const before = frames.filter(f => f.type === "events_resync").length;
    send(1, { type: "turn_start" }, "e2");
    await settle(() => frames.filter(f => f.type === "events_resync").length > before);
    assert.equal(frames.filter(f => f.type === "events_resync").length, before + 1);
  } finally {
    rs.stop();
    await relay.close();
  }
});

test("remote sessions proxy GET /sessions/:id/file via read_file op with sandbox headers and downgrade notice", async () => {
  const html = "<!doctype html><html><body><h1>Remote Deck</h1></body></html>";
  let nextReply = {
    status: 200,
    body: { name: "deck.html", mimeType: "text/html; charset=utf-8", encoding: "base64", data: Buffer.from(html).toString("base64") },
  };
  const posted = [];
  const sseClients = new Set();
  const sessions = [{ sessionId: "r-file", hostId: "h-1", device: "macbook", cwd: "/Users/brain/dev", streaming: false }];

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/v1/remote/events") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      res.write(`event: sessions\ndata: ${JSON.stringify({ sessions })}\n\n`);
      sseClients.add(res);
      req.on("close", () => sseClients.delete(res));
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/remote/sessions") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ sessions }));
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    posted.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    res.writeHead(nextReply.status, { "content-type": "application/json" }).end(JSON.stringify(nextReply.body));
  });

  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const rs = createRemoteSessions({ baseUrl: `http://127.0.0.1:${port}`, token: "tok", hub: new EventHub(), log: () => {} });
  const app = new Hono();
  registerRemoteSessionRoutes(app, rs);
  rs.start();

  try {
    for (let i = 0; i < 60 && !rs.owns("r-file"); i++) await new Promise(r => setTimeout(r, 15));
    assert.equal(rs.owns("r-file"), true);
    assert.equal(rs.list()[0].title, "New session");

    const inlineRes = await app.request("/sessions/r-file/file?path=%2FUsers%2Fbrain%2Fdev%2Fdeck.html");
    assert.equal(inlineRes.status, 200);
    assert.equal(inlineRes.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(inlineRes.headers.get("content-disposition"), 'inline; filename="deck.html"');
    assert.match(inlineRes.headers.get("content-security-policy") || "", /sandbox allow-scripts/);
    assert.equal(await inlineRes.text(), html);
    assert.deepEqual(posted[0], { op: "read_file", path: "/Users/brain/dev/deck.html" });

    const dlRes = await app.request("/sessions/r-file/file?path=%2FUsers%2Fbrain%2Fdev%2Fdeck.html&download=1");
    assert.equal(dlRes.status, 200);
    assert.equal(dlRes.headers.get("content-disposition"), 'attachment; filename="deck.html"');

    // An older pi-sync takes the models op for an empty prompt; it must not surface as one.
    nextReply = { status: 400, body: { error: "empty_message" } };
    const oldModels = await app.request("/sessions/r-file/models");
    assert.equal(oldModels.status, 409);
    assert.equal((await oldModels.json()).error, "models_unsupported");

    // Older pi-sync host answers 400 empty_message -> 409 file_access_unsupported with upgrade hint.
    nextReply = { status: 400, body: { error: "empty_message" } };
    const oldHost = await app.request("/sessions/r-file/file?path=%2FUsers%2Fbrain%2Fdev%2Fdeck.html");
    assert.equal(oldHost.status, 409);
    const oldBody = await oldHost.json();
    assert.equal(oldBody.error, "file_access_unsupported");
    assert.match(oldBody.message, /macbook/);
  } finally {
    rs.stop();
    for (const c of sseClients) c.end();
    await new Promise(r => server.close(r));
  }
});

test("remote sessions broadcast streaming on turn_start and do not hijack non-remote close requests", async () => {
  const relay = await startFakeRelay("ctrl-tok");
  relay.setSessions([{ sessionId: "r-status", hostId: "h-1", device: "tau", cwd: "/home/brain", streaming: false }]);
  const hub = new EventHub();
  const frames = [];
  hub.addClient(frame => { if (frame.startsWith("id:")) frames.push(JSON.parse(frame.split("\ndata: ")[1])); });
  const rs = createRemoteSessions({ baseUrl: relay.url, token: "ctrl-tok", hub, log: () => {} });
  const app = new Hono();
  registerRemoteSessionRoutes(app, rs);
  let fallbackClosed = false;
  app.post("/sessions/:id/close", c => {
    fallbackClosed = true;
    return c.json({ ok: true, local: true });
  });
  rs.start();

  try {
    for (let i = 0; i < 60 && !rs.owns("r-status"); i++) await new Promise(r => setTimeout(r, 15));
    assert.equal(rs.owns("r-status"), true);

    frames.length = 0;
    relay.emitEvent("r-status", { type: "turn_start" });
    for (let i = 0; i < 40 && !frames.some(e => e.type === "remote_sessions" && e.sessions?.[0]?.streaming); i++) {
      await new Promise(r => setTimeout(r, 15));
    }
    const snap = frames.find(e => e.type === "remote_sessions" && e.sessions?.[0]?.streaming);
    assert.ok(snap, "turn_start broadcasts updated remote_sessions with streaming: true");

    const localRes = await app.request("/sessions/r-status/close", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "session" }),
    });
    assert.equal(localRes.status, 200);
    assert.equal(fallbackClosed, true);
    assert.equal(relay.posted.some(p => p.path === "/v1/remote/sessions/r-status/close"), false);

    const remoteRes = await app.request("/sessions/r-status/close", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "remote" }),
    });
    assert.equal(remoteRes.status, 200);
    assert.equal(relay.posted.some(p => p.path === "/v1/remote/sessions/r-status/close"), true);
  } finally {
    rs.stop();
    await relay.close();
  }
});

test("remote subagent_activity events stream live and merge from transcript snapshot", async () => {
  const relay = await startFakeRelay("ctrl-tok");
  relay.setSessions([
    { sessionId: "r-sub", hostId: "h-sub", device: "macbook", cwd: "/Users/brain", title: "swarm", streaming: true },
  ]);
  relay.setTranscript({
    sessionId: "r-sub",
    device: "macbook",
    cwd: "/Users/brain",
    title: "swarm",
    streaming: true,
    entries: [],
    subagents: [
      {
        runId: "w1",
        parentMessageId: "root",
        revision: 2,
        status: "running",
        description: "Audit worker",
        activity: "reading files",
        toolCount: 3,
        createdAt: "2026-01-01T00:00:01.000Z",
        startedAt: "2026-01-01T00:00:01.000Z",
        eventType: "progress",
      },
    ],
  });
  const hub = new EventHub();
  const frames = [];
  hub.addClient(frame => { if (frame.startsWith("id:")) frames.push(JSON.parse(frame.split("\ndata: ")[1])); });
  const rs = createRemoteSessions({ baseUrl: relay.url, token: "ctrl-tok", hub, log: () => {} });
  rs.start();

  try {
    for (let i = 0; i < 60 && !rs.owns("r-sub"); i++) await new Promise(r => setTimeout(r, 15));
    const tx = await rs.transcript("r-sub");
    assert.equal(tx.status, 200);
    const snapAgent = tx.body.records.find(r => r.role === "activity" && r.kind === "agent" && r.runId === "w1");
    assert.ok(snapAgent, "transcript includes active subagent from snapshot");
    assert.equal(snapAgent.status, "running");
    assert.equal(snapAgent.activity, "reading files");
    assert.equal(snapAgent.toolCount, 3);

    frames.length = 0;
    relay.emitEvent("r-sub", {
      type: "subagent_activity",
      eventType: "progress",
      data: {
        runId: "w1",
        parentMessageId: "root",
        revision: 3,
        status: "running",
        description: "Audit worker",
        activity: "running tests",
        toolCount: 5,
        eventType: "progress",
      },
    });
    for (let i = 0; i < 40 && !frames.some(e => e.type === "activity" && e.record?.runId === "w1"); i++) {
      await new Promise(r => setTimeout(r, 15));
    }
    const liveEvt = frames.find(e => e.type === "activity" && e.record?.runId === "w1");
    assert.ok(liveEvt, "subagent_activity emits live activity SSE event");
    assert.equal(liveEvt.record.activity, "running tests");
    assert.equal(liveEvt.record.toolCount, 5);

    relay.setTranscript({
      sessionId: "r-sub",
      entries: [{ type: "custom", customType: "subagents:record", id: "native-completion", data: {
        id: "w1", description: "Audit worker", status: "completed", toolUses: 7,
        startedAt: Date.parse("2026-01-01T00:00:04.000Z"), completedAt: Date.parse("2026-01-01T00:00:05.000Z"),
        result: "Found the missing check.",
      } }],
      subagents: [{ runId: "w1", revision: 4, status: "running", eventType: "resuming", startedAt: "2026-01-01T00:00:01.000Z" }],
    });
    const refreshed = await rs.transcript("r-sub");
    assert.deepEqual(refreshed.body.records.filter(r => r.runId === "w1").map(r => [r.status, r.summary]), [
      ["completed", "Found the missing check."],
    ]);
  } finally {
    rs.stop();
    await relay.close();
  }
});
