import assert from "node:assert/strict";
import test from "node:test";
import primeDmExtension from "../server/extensions/prime-dm.js";
import { createPrimeDeliverer, createWorkerDms } from "../workspaced/dm.js";
import { createLifecycle } from "../workspaced/lifecycle.js";
import { createArgs, sandboxPolicy, sandboxSpec } from "../workspaced/openshell.js";
import { createPrimeDmHub, pickPrimeConversationSession, primeDmPrompt, primeFromToken, tokenForPrime } from "../workspaced/prime-dm.js";

class MockWebSocket extends EventTarget {
  constructor(url, opts) {
    super();
    this.url = url;
    this.opts = opts;
    this.readyState = 0;
    this.sent = [];
    MockWebSocket.last = this;
  }
  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }
  send(data) {
    this.sent.push(JSON.parse(data));
  }
  receive(frame) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }));
  }
  close() {
    this.readyState = 3;
    this.dispatchEvent(new Event("close"));
  }
}

test("per-Prime HMAC tokens isolate Prime identities and reject forged tokens", () => {
  const secret = "s".repeat(32);
  const secTok = tokenForPrime(secret, "secretary");
  const labTok = tokenForPrime(secret, "labrat");
  assert.ok(secTok && labTok && secTok !== labTok);
  assert.equal(primeFromToken(secret, ["secretary", "labrat"], `Bearer ${secTok}`), "secretary");
  assert.equal(primeFromToken(secret, ["secretary", "labrat"], `Bearer ${labTok}`), "labrat");
  assert.equal(primeFromToken(secret, ["secretary"], `Bearer ${labTok}`), null);
  assert.equal(primeFromToken(secret, ["secretary", "labrat"], "Bearer wrong"), null);
});

test("createPrimeDmHub syncs peers, routes outbound/local/inbound DMs, and enforces per-Prime HTTP auth", async () => {
  const delivered = [];
  const hub = createPrimeDmHub({
    relayUrl: "ws://relay.test/v1/connect",
    relayToken: "t".repeat(32),
    hostName: "prime",
    getPrimeNames: () => ["secretary", "labrat"],
    deliverToPrime: async (name, msg) => { delivered.push({ name, ...msg }); },
    WebSocketImpl: MockWebSocket,
    log: () => {},
  });
  hub.start();
  const ws = MockWebSocket.last;
  assert.equal(ws.opts?.headers?.authorization, `Bearer ${"t".repeat(32)}`);
  ws.open();

  assert.equal(ws.sent[0].op, "sync_peers");
  assert.deepEqual(ws.sent[0].peers.map(p => p.address), ["pi:labrat", "pi:secretary"]);
  // The relay rejects the whole sync if any key has other characters (hub.go sessionKeyPattern).
  for (const p of ws.sent[0].peers) assert.match(p.sessionKey, /^[A-Za-z0-9_-]{1,128}$/);

  // Relay pushes remote peers (including a one-way worker:labrat duplicate that should be hidden).
  ws.receive({
    op: "peers",
    peers: [
      { address: "mac/pi:swarm", name: "swarm", kind: "pi", sendOnly: false },
      { address: "worker:labrat", name: "labrat", kind: "worker", sendOnly: true },
    ],
  });

  // HTTP layer on port 3151 authenticates each Prime by its own token.
  const app = createWorkerDms({
    provider: { list: async () => [] },
    lifecycle: { info: async () => null, begin() {}, end() {} },
    primeDmHub: hub,
  });

  const unauth = await app.request("/v1/prime-dm/peers");
  assert.equal(unauth.status, 401);

  const secAuth = { authorization: `Bearer ${hub.tokenForPrime("secretary")}` };
  const peersRes = await app.request("/v1/prime-dm/peers", { headers: secAuth });
  assert.equal(peersRes.status, 200);
  const peersBody = await peersRes.json();
  assert.equal(peersBody.self, "prime/pi:secretary");
  assert.deepEqual(peersBody.peers.map(p => p.address), ["prime/pi:labrat", "mac/pi:swarm"]);

  // Prime-to-prime DM delivers locally without going through the relay.
  const localRes = await app.request("/v1/prime-dm/send", {
    method: "POST",
    headers: { ...secAuth, "content-type": "application/json" },
    body: JSON.stringify({ to: "prime/pi:labrat", text: "Is qbittorrent healthy?" }),
  });
  assert.equal(localRes.status, 200);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].name, "labrat");
  assert.equal(delivered[0].from, "prime/pi:secretary");

  // Outbound DM to a Mac session goes over the relay WebSocket with pinned `from: "pi:secretary"`.
  const sendPromise = app.request("/v1/prime-dm/send", {
    method: "POST",
    headers: { ...secAuth, "content-type": "application/json" },
    body: JSON.stringify({ to: "mac/pi:swarm", text: "Go ahead and merge #12." }),
  });
  await new Promise(r => setImmediate(r));
  const outFrame = ws.sent.at(-1);
  assert.equal(outFrame.op, "send");
  assert.equal(outFrame.from, "pi:secretary");
  assert.match(outFrame.fromSessionKey, /^[A-Za-z0-9_-]{1,128}$/);
  assert.equal(outFrame.to, "mac/pi:swarm");
  ws.receive({ op: "send_ack", reqId: outFrame.reqId, messageId: outFrame.messageId, ok: true, sentTo: "mac/pi:swarm", status: "submitted" });
  const remoteRes = await sendPromise;
  assert.equal(remoteRes.status, 200);
  const remoteBody = await remoteRes.json();
  assert.equal(remoteBody.ok, true);
  assert.equal(remoteBody.sent_to, "mac/pi:swarm");

  // Inbound DM, in the relay's deliverFrame shape: acked by deliveryId, then reported as a receipt.
  const inbound = {
    op: "deliver", deliveryId: "d1", messageId: "m_in_1", fromHost: "mac", fromAddress: "mac/pi:swarm",
    fromSessionKey: "key1", to: "pi:secretary", toSessionKey: "prime-secretary", text: "Merged!",
  };
  ws.receive(inbound);
  assert.deepEqual(ws.sent.at(-1), { op: "deliver_ack", deliveryId: "d1", ok: true });
  await new Promise(r => setImmediate(r));
  assert.equal(delivered.length, 2);
  assert.equal(delivered[1].name, "secretary");
  assert.equal(delivered[1].from, "mac/pi:swarm");
  assert.deepEqual(ws.sent.at(-1), {
    op: "receipt", toHost: "mac", toAddress: "pi:swarm", toSessionKey: "key1",
    fromPeer: "pi:secretary", messageId: "m_in_1", status: "delivered",
  });

  // A repeat after a lost ack is acked again but not delivered again.
  ws.receive({ ...inbound, deliveryId: "d2" });
  assert.deepEqual(ws.sent.at(-1), { op: "deliver_ack", deliveryId: "d2", ok: true });
  await new Promise(r => setImmediate(r));
  assert.equal(delivered.length, 2);

  // A sender that doesn't match its host is refused.
  ws.receive({ ...inbound, deliveryId: "d3", messageId: "m_in_2", fromAddress: "tau/pi:swarm" });
  assert.equal(ws.sent.at(-1).ok, false);

  hub.stop();
});

test("openshell policy, args, and spec include prime-dm only when enabled for a Prime", () => {
  const grant = { name: "secretary", provider: "openshell", egress: [], packages: [], environment: {}, memory: true };
  const withoutDm = sandboxPolicy(grant);
  assert.equal(withoutDm.network_policies?.["prime-dm"], undefined);

  const withDm = sandboxPolicy(grant, { primeDmEndpoint: { host: "pi-workspaced.pi-workspaced.svc.cluster.local", port: 3151 } });
  assert.equal(withDm.network_policies["prime-dm"].endpoints[0].host, "pi-workspaced.pi-workspaced.svc.cluster.local");
  assert.equal(withDm.network_policies["prime-dm"].endpoints[0].port, 3151);

  const specOff = sandboxSpec("img:1", grant);
  const specOn = sandboxSpec("img:1", grant, [], null, { primeDm: true });
  assert.notEqual(specOff, specOn);

  const args = createArgs({
    name: "secretary",
    repository: "project:secretary",
    grant,
    config: { image: "img:1" },
    policyFile: "/tmp/p.yaml",
    primeDm: { url: "http://pi-workspaced.pi-workspaced.svc.cluster.local:3151", token: "tok123" },
  });
  assert.ok(args.includes("PI_PRIME_DM_URL=http://pi-workspaced.pi-workspaced.svc.cluster.local:3151"));
  assert.ok(args.includes("PI_PRIME_DM_TOKEN=tok123"));
});

test("pickPrimeConversationSession prefers persistent conversation session and primeDmPrompt is bidirectional", () => {
  const state = {
    projects: [{
      id: "pp-secretary",
      sessions: [
        { id: "run_1", name: "secretary: triage/triage", agentKind: "run" },
        { id: "conv_1", name: "secretary", agentKind: "conversation" },
      ],
    }],
  };
  assert.equal(pickPrimeConversationSession(state, "secretary"), "conv_1");
  const prompt = primeDmPrompt("mac/pi:swarm", "Hello");
  assert.ok(prompt.includes('from="mac/pi:swarm"'));
  assert.ok(prompt.includes("dm_send"));
  assert.ok(!prompt.includes('one-way="true"'));
});

test("prime-dm Pi extension registers dm_peers and dm_send only when PI_PRIME_DM_* env vars are set", () => {
  const prevUrl = process.env.PI_PRIME_DM_URL;
  const prevTok = process.env.PI_PRIME_DM_TOKEN;
  try {
    delete process.env.PI_PRIME_DM_URL;
    delete process.env.PI_PRIME_DM_TOKEN;
    const none = [];
    primeDmExtension({ registerTool: t => none.push(t.name) });
    assert.deepEqual(none, []);

    process.env.PI_PRIME_DM_URL = "http://127.0.0.1:3151";
    process.env.PI_PRIME_DM_TOKEN = "abc";
    const tools = [];
    primeDmExtension({ registerTool: t => tools.push(t.name) });
    assert.deepEqual(tools, ["dm_peers", "dm_send"]);
  } finally {
    if (prevUrl === undefined) delete process.env.PI_PRIME_DM_URL; else process.env.PI_PRIME_DM_URL = prevUrl;
    if (prevTok === undefined) delete process.env.PI_PRIME_DM_TOKEN; else process.env.PI_PRIME_DM_TOKEN = prevTok;
  }
});

// Uses the real lifecycle: a stub once hid a call to a method it doesn't have.
function sleepingPrime({ sessions = [], wakes = true } = {}) {
  const calls = [];
  let state = "sleeping";
  const provider = {
    list: async () => [{ name: "secretary", provider: "openshell", state }],
    scale: async (name, replicas) => { calls.push(`scale ${name} ${replicas}`); if (wakes) state = replicas ? "running" : "sleeping"; },
    upstream: () => ({ url: "http://worker.test", headers: { "x-gateway": "1" } }),
  };
  const fetchImpl = async (url, init = {}) => {
    const path = new URL(url).pathname;
    if (path === "/api/health") return state === "running" ? Response.json({ ok: true }) : new Response("", { status: 503 });
    calls.push({ path, body: init.body ? JSON.parse(init.body) : null });
    if (path === "/api/state") return Response.json({ projects: [{ id: "pp-secretary", sessions }] });
    if (path === "/api/projects/pp-secretary/sessions") return Response.json({ id: "conv_new" });
    return Response.json({ ok: true });
  };
  const lifecycle = createLifecycle({ provider, fetchImpl, idleMs: 0, pollMs: 1, wakeTimeoutMs: 30, log: () => {} });
  return { calls, lifecycle, deliver: createPrimeDeliverer({ provider, lifecycle, fetchImpl, log: () => {} }) };
}
const DM = { from: "mac/pi:swarm", text: "Hello", messageId: "msg-0001" };

test("a DM wakes a sleeping Prime and lands in its conversation", async () => {
  // As a worker reports them: agentKind is added by web, so only the name tells them apart.
  const { calls, lifecycle, deliver } = sleepingPrime({ sessions: [{ id: "run_1", name: "secretary: triage" }, { id: "conv_1", name: "secretary" }] });
  await deliver("secretary", DM);
  lifecycle.stop();
  assert.equal(calls[0], "scale secretary 1");
  assert.equal(calls.at(-1).path, "/api/sessions/conv_1/message");
  assert.equal(calls.at(-1).body.mode, "followUp");
  assert.match(calls.at(-1).body.text, /from="mac\/pi:swarm"/);
});

test("a DM creates the Prime's conversation when it has none, and fails when it won't wake", async () => {
  const fresh = sleepingPrime();
  await fresh.deliver("secretary", DM);
  fresh.lifecycle.stop();
  assert.equal(fresh.calls.at(-1).path, "/api/sessions/conv_new/message");

  const stuck = sleepingPrime({ wakes: false });
  await assert.rejects(stuck.deliver("secretary", DM), /did not wake/);
  stuck.lifecycle.stop();
});

test("createPrimeDmHub derives requestedPolicy and multi-grant meta from prime authorities, blocks cc targets, and logs audit events", async () => {
  const logs = [];
  const authoritiesByPrime = {
    secretary: [{
      grant: "authority-delegate@0123456789ab",
      name: "authority-delegate",
      actions: ["approve_decision", "approve_merge", "assign_work"],
      targets: ["mac/pi:*", "tau/pi:*"],
      note: "Routine approvals within Bryan's intent.",
    }],
    "bunker-director": [
      {
        grant: "bunker-director-swarm@fedcba987654",
        name: "bunker-director-swarm",
        actions: ["approve_decision", "approve_merge", "approve_publish", "assign_work"],
        targets: ["mac/pi:bunker-swarm"],
        repos: ["bry-guy/bunker"],
        note: "Scoped strictly to bry-guy/bunker iteration.",
      },
      {
        grant: "bunker-director-notes@112233445566",
        name: "bunker-director-notes",
        actions: ["assign_work"],
        targets: ["mac/pi:bunker-swarm"],
      },
    ],
    labrat: [],
  };
  const hub = createPrimeDmHub({
    relayUrl: "ws://relay.test/v1/connect",
    relayToken: "t".repeat(32),
    hostName: "prime",
    getPrimeNames: () => Object.keys(authoritiesByPrime),
    getPrimeAuthorities: name => authoritiesByPrime[name] || [],
    deliverToPrime: async () => {},
    WebSocketImpl: MockWebSocket,
    log: line => logs.push(line),
  });
  hub.start();
  const ws = MockWebSocket.last;
  ws.open();

  const sendAndAck = async (fromPrime, to, text) => {
    const promise = hub.sendFromPrime(fromPrime, { to, text });
    const frame = ws.sent.at(-1);
    ws.receive({ op: "send_ack", reqId: frame.reqId, messageId: frame.messageId, ok: true, sentTo: to, status: "submitted" });
    await promise;
    return frame;
  };

  const secFrame = await sendAndAck("secretary", "mac/pi:pi-web-polish", "Approved to merge.");
  assert.equal(secFrame.toSessionKey, "");
  assert.equal(secFrame.requestedPolicy, "tools");
  assert.deepEqual(secFrame.meta, {
    "grant.1": "authority-delegate@0123456789ab | actions=approve_decision,approve_merge,assign_work | scope=general (non-deploy, non-CODEOWNERS) | note=Routine approvals within Bryan's intent.",
  });

  const dirMatch = await sendAndAck("bunker-director", "mac/pi:bunker-swarm-a1b2c3d4", "Build scene 2.");
  assert.equal(dirMatch.requestedPolicy, "tools");
  assert.deepEqual(dirMatch.meta, {
    "grant.1": "bunker-director-notes@112233445566 | actions=assign_work | scope=general (non-deploy, non-CODEOWNERS)",
    "grant.2": "bunker-director-swarm@fedcba987654 | actions=approve_decision,approve_merge,approve_publish,assign_work | repos=bry-guy/bunker | note=Scoped strictly to bry-guy/bunker iteration.",
  });

  const dirOutside = await sendAndAck("bunker-director", "mac/pi:swarm", "Out of scope.");
  assert.equal(dirOutside.requestedPolicy, "reply-only");
  assert.equal(dirOutside.meta, undefined);

  const ccRejected = await hub.sendFromPrime("secretary", { to: "mac/cc:claude", text: "Should reject cc." });
  assert.equal(ccRejected.ok, false);
  assert.equal(ccRejected.status, 400);
  assert.equal(ccRejected.error, "invalid_target");

  const labFrame = await sendAndAck("labrat", "mac/pi:bunker-swarm", "Health report.");
  assert.equal(labFrame.requestedPolicy, "reply-only");
  assert.equal(labFrame.meta, undefined);

  const auditEvents = logs
    .map(l => { try { return JSON.parse(l); } catch { return null; } })
    .filter(e => e?.event === "prime_dm_authority");
  assert.equal(auditEvents.length, 4);
  assert.deepEqual(auditEvents[0].grants, [{
    grant: "authority-delegate@0123456789ab",
    actions: ["approve_decision", "approve_merge", "assign_work"],
  }]);
  assert.equal(auditEvents[0].requestedPolicy, "tools");
  assert.equal(auditEvents[1].grants.length, 2);
  assert.deepEqual(auditEvents[1].grants[1].repos, ["bry-guy/bunker"]);
  assert.deepEqual(auditEvents[3].grants, []);
  assert.equal(auditEvents[3].requestedPolicy, "reply-only");

  hub.stop();
});
