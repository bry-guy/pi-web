// Bidirectional Switchboard DMs for all Primes managed by workspaced.
// workspaced connects to switchboard-relay as a single host (default "prime"), advertises each Prime
// as `pi:<name>` (visible everywhere as `prime/pi:<name>`), routes inbound DMs to that Prime's
// persistent conversation session, and exposes per-Prime authenticated HTTP endpoints on the DM port
// so Prime sandboxes can call `dm_peers` and `dm_send` without holding relay credentials.
import { createHmac, randomUUID } from "node:crypto";
import { matchPrimeAuthority } from "./agent-grants.js";
import { validName } from "./manifests.js";
import { tokenMatches } from "./token.js";

const MAX_TEXT = 32_000;
const QUEUE_MODES = new Set(["off", "blip", "always"]);
const MAX_SEEN = 512;
const SENDER_RE = /^[a-z0-9][a-z0-9-]{0,31}\/(?:pi|cc):[\w.-]{1,128}$/;
const TARGET_RE = /^[a-z0-9][a-z0-9-]{0,31}\/(?:pi|cc):[\w.-]{1,128}$|^worker:[a-z0-9][a-z0-9-]{0,62}(?::[A-Za-z0-9_-]{8,128})?$/;

// The relay accepts only [A-Za-z0-9_-] in session keys.
const sessionKeyFor = primeName => `prime-${primeName}`;

/** Deterministic per-Prime bearer token so running sandboxes keep working across workspaced restarts. */
export function tokenForPrime(secret, primeName) {
  if (!secret || !validName(primeName)) return null;
  return createHmac("sha256", String(secret)).update(`prime-dm:v1:${primeName}`).digest("hex");
}

/** Identifies which Prime owns the bearer token in `authHeader`, or null if none match. */
export function primeFromToken(secret, primeNames, authHeader) {
  if (!secret || !authHeader) return null;
  for (const name of primeNames || []) {
    const expected = tokenForPrime(secret, name);
    if (expected && tokenMatches(authHeader, expected)) return name;
  }
  return null;
}

export function primeDmPrompt(from, text) {
  const body = String(text || "").replace(/<(\/?cross-session-message)/gi, "&lt;$1");
  return `<cross-session-message from="${from}">\n${body}\n</cross-session-message>\n\nThis message came from another session over Switchboard. You can reply using dm_send(to="${from}", text=...).`;
}

/**
 * Picks a Prime's persistent `conversation` session from worker /api/state; falls back to the
 * session named after the Prime, else null (caller creates a conversation session).
 */
export function pickPrimeConversationSession(state, primeName) {
  const projects = Array.isArray(state?.projects) ? state.projects : [];
  const proj = projects.find(p => p?.id === `pp-${primeName}` || p?.name === primeName || p?.workspace === primeName);
  const flat = [];
  const walk = list => {
    for (const s of Array.isArray(list) ? list : []) {
      if (s?.id) flat.push(s);
      walk(s?.children);
    }
  };
  if (proj) walk(proj.sessions);
  const conv = flat.find(s => s.agentKind === "conversation")
    || flat.find(s => s.name === primeName || s.title === primeName);
  return conv?.id || null;
}

export function createPrimeDmHub({
  relayUrl = "",
  relayToken = "",
  hostName = "prime",
  getPrimeNames = () => [],
  getPrimeAuthorities = () => [],
  deliverToPrime = null,
  WebSocketImpl = globalThis.WebSocket,
  perMinute = 20,
  now = Date.now,
  log = console.log,
  reconnectMs = 5_000,
  sendTimeoutMs = 10_000,
  syncIntervalMs = 30_000,
} = {}) {
  const enabled = Boolean(relayUrl && relayToken && relayToken.length >= 16);
  let ws = null;
  let closed = false;
  let reconnectTimer = null;
  let syncTimer = null;
  let remotePeers = [];
  const pending = new Map(); // reqId -> { resolve, timer }
  const recent = new Map(); // primeName -> timestamps in last 60s
  const seen = new Set(); // fromHost/messageId already accepted
  const lines = new Map(); // primeName -> the delivery its next DM waits for, to keep order

  const primeNames = () => [...new Set((getPrimeNames?.() || []).filter(n => validName(n)))].sort();

  const overLimit = primeName => {
    const times = (recent.get(primeName) || []).filter(t => now() - t < 60_000);
    recent.set(primeName, times);
    if (times.length >= perMinute) return true;
    times.push(now());
    return false;
  };

  function sendFrame(frame) {
    if (!ws || ws.readyState !== 1) return false;
    try {
      ws.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  function syncPeers() {
    const peers = primeNames().map(name => ({
      address: `pi:${name}`,
      name,
      kind: "pi",
      sessionKey: sessionKeyFor(name),
      displayName: name,
    }));
    sendFrame({ op: "sync_peers", peers });
  }

  function clearPending(reason) {
    for (const [reqId, entry] of pending) {
      clearTimeout(entry.timer);
      entry.resolve({ ok: false, error: reason });
      pending.delete(reqId);
    }
  }

  function handleDeliver(msg) {
    const messageId = String(msg.messageId || "");
    const from = String(msg.fromAddress || "");
    const fromHost = String(msg.fromHost || "");
    const to = String(msg.to || "");
    const text = String(msg.text || "");
    const primeName = to.startsWith("pi:") ? to.slice(3) : "";
    const ack = result => sendFrame({ op: "deliver_ack", deliveryId: msg.deliveryId, ...result });
    if (!messageId || !text || !SENDER_RE.test(from) || !from.startsWith(`${fromHost}/`)) {
      ack({ ok: false, retryable: false, error: "Invalid delivery" });
      return;
    }
    if (!primeNames().includes(primeName) || !deliverToPrime) {
      ack({ ok: false, retryable: false, error: "Unknown prime" });
      return;
    }
    // Waking a Prime outlasts the relay's 5s ack timeout, so acknowledge on receipt and report the
    // outcome as a receipt. The relay repeats a DM whose ack was lost; never deliver it twice.
    ack({ ok: true });
    const key = `${fromHost}/${messageId}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (seen.size > MAX_SEEN) seen.delete(seen.values().next().value);

    const receipt = status => sendFrame({
      op: "receipt",
      toHost: fromHost,
      toAddress: from.slice(fromHost.length + 1),
      toSessionKey: String(msg.fromSessionKey || ""),
      fromPeer: to,
      messageId,
      status,
    });
    const run = (lines.get(primeName) || Promise.resolve()).then(async () => {
      try {
        await deliverToPrime(primeName, { from, text, messageId });
        receipt("delivered");
      } catch (err) {
        log(`workspaced: prime DM ${JSON.stringify(messageId)} to ${primeName} failed: ${JSON.stringify(String(err?.message || err).slice(0, 180))}`);
        receipt("dropped");
      } finally {
        if (lines.get(primeName) === run) lines.delete(primeName);
      }
    });
    lines.set(primeName, run);
  }

  function handleFrame(raw) {
    let msg;
    try { msg = JSON.parse(String(raw)); } catch { return; }
    if (!msg || typeof msg !== "object") return;
    if (msg.op === "peers" && Array.isArray(msg.peers)) {
      remotePeers = msg.peers;
    } else if (msg.op === "send_ack" && msg.reqId) {
      const entry = pending.get(msg.reqId);
      if (entry) {
        clearTimeout(entry.timer);
        pending.delete(msg.reqId);
        entry.resolve({
          ok: Boolean(msg.ok),
          sent_to: msg.sentTo || null,
          status: msg.status || null,
          error: msg.error || null,
        });
      }
    } else if (msg.op === "deliver") {
      handleDeliver(msg);
    } else if (msg.op === "error") {
      log(`workspaced: switchboard relay error: ${JSON.stringify(String(msg.error || "").slice(0, 200))}`);
    }
  }

  function scheduleReconnect() {
    if (closed || reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, reconnectMs);
    reconnectTimer.unref?.();
  }

  function connect() {
    if (!enabled || closed || typeof WebSocketImpl !== "function") return;
    try {
      ws = new WebSocketImpl(relayUrl, { headers: { authorization: `Bearer ${relayToken}` } });
    } catch (err) {
      log(`workspaced: switchboard relay connect failed: ${err?.message || err}`);
      scheduleReconnect();
      return;
    }
    ws.addEventListener("open", () => {
      log(`workspaced: connected to switchboard relay as ${hostName}`);
      syncPeers();
    });
    ws.addEventListener("message", ev => handleFrame(ev.data));
    ws.addEventListener("error", () => {});
    ws.addEventListener("close", () => {
      ws = null;
      clearPending("Switchboard relay disconnected");
      scheduleReconnect();
    });
  }

  function listPeers(forPrime) {
    const names = primeNames();
    const primeSet = new Set(names);
    const siblings = names
      .filter(n => n !== forPrime)
      .map(n => ({ address: `${hostName}/pi:${n}`, name: n, kind: "pi", displayName: n, sendOnly: false }));
    const filteredRemote = remotePeers.filter(p => {
      const addr = String(p?.address || "");
      if (addr === `${hostName}/pi:${forPrime}`) return false;
      // Hide one-way worker:<prime> aliases when the Prime is a full bidirectional peer.
      if (addr.startsWith("worker:") && primeSet.has(addr.slice("worker:".length))) return false;
      return true;
    });
    return {
      self: `${hostName}/pi:${forPrime}`,
      connected: Boolean(ws && ws.readyState === 1),
      peers: [...siblings, ...filteredRemote],
    };
  }

  async function sendFromPrime(fromPrime, { to, text, queueMode = "blip" } = {}) {
    if (!primeNames().includes(fromPrime)) return { ok: false, status: 403, error: "unknown_prime" };
    const target = String(to || "").trim();
    const body = String(text || "").trim();
    const mode = QUEUE_MODES.has(queueMode) ? queueMode : "blip";
    if (!target || !TARGET_RE.test(target)) return { ok: false, status: 400, error: "invalid_target" };
    if (!body || [...body].length > MAX_TEXT) return { ok: false, status: 400, error: "invalid_text" };
    if (overLimit(fromPrime)) return { ok: false, status: 429, error: "rate_limited" };

    const messageId = `pdm_${randomUUID().replace(/-/g, "")}`;
    const fromAddr = `${hostName}/pi:${fromPrime}`;

    // Prime-to-prime DMs deliver locally without bouncing off switchboard-relay.
    if (target.startsWith(`${hostName}/pi:`)) {
      const targetPrime = target.slice(`${hostName}/pi:`.length);
      if (targetPrime === fromPrime) return { ok: false, status: 400, error: "cannot_dm_self" };
      if (!primeNames().includes(targetPrime) || !deliverToPrime) return { ok: false, status: 404, error: "unknown_prime" };
      await deliverToPrime(targetPrime, { from: fromAddr, text: body, messageId });
      return { ok: true, sent_to: target, status: "submitted", messageId };
    }

    if (!ws || ws.readyState !== 1) return { ok: false, status: 503, error: "relay_disconnected" };
    const reqId = `req_${randomUUID().replace(/-/g, "")}`;
    const isWorkerTarget = target.startsWith("worker:");
    const authority = isWorkerTarget ? null : matchPrimeAuthority(getPrimeAuthorities?.(fromPrime) || [], target);
    const requestedPolicy = authority ? "tools" : "reply-only";
    const meta = authority
      ? { grant: authority.grant, authority: authority.level, scope: authority.note }
      : undefined;
    const frame = {
      op: "send",
      reqId,
      messageId,
      from: `pi:${fromPrime}`,
      fromSessionKey: sessionKeyFor(fromPrime),
      to: target,
      toSessionKey: "",
      text: body,
      queueMode: mode,
      ...(isWorkerTarget ? {} : { requestedPolicy }),
      ...(meta ? { meta } : {}),
    };
    if (!isWorkerTarget) {
      log(JSON.stringify({
        event: "prime_dm_authority",
        prime: fromPrime,
        to: target,
        messageId,
        requestedPolicy,
        grant: authority ? authority.grant : null,
        authority: authority ? authority.level : "none",
      }));
    }
    return await new Promise(resolve => {
      const timer = setTimeout(() => {
        pending.delete(reqId);
        resolve({ ok: false, status: 504, error: "relay_timeout" });
      }, sendTimeoutMs);
      timer.unref?.();
      pending.set(reqId, { resolve, timer });
      if (!sendFrame(frame)) {
        clearTimeout(timer);
        pending.delete(reqId);
        resolve({ ok: false, status: 503, error: "relay_disconnected" });
      }
    });
  }

  return {
    enabled,
    hostName,
    tokenForPrime: name => (enabled ? tokenForPrime(relayToken, name) : null),
    primeFromToken: authHeader => (enabled ? primeFromToken(relayToken, primeNames(), authHeader) : null),
    isPrime: name => primeNames().includes(name),
    listPeers,
    sendFromPrime,
    syncPeers,
    start() {
      if (!enabled) return;
      closed = false;
      connect();
      syncTimer = setInterval(syncPeers, syncIntervalMs);
      syncTimer.unref?.();
    },
    stop() {
      closed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (syncTimer) clearInterval(syncTimer);
      reconnectTimer = null;
      syncTimer = null;
      clearPending("Shutdown");
      try { ws?.close(); } catch { /* ignore */ }
      ws = null;
    },
  };
}
