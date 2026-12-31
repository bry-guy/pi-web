// One-way DMs from trusted sessions into running OpenShell workers, for the switchboard relay (bry-guy/switchboard).
// A separate port with its own token, so the relay can do this and nothing else workspaced does.
// Workers are untrusted: every answer is decided before the worker is contacted, so neither what a
// worker says nor how long it takes reaches the sender. Delivery failures are only logged here.
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { upstreamFetch, upstreamOf } from "./lifecycle.js";
import { validName } from "./manifests.js";
import { pickPrimeConversationSession, primeDmPrompt } from "./prime-dm.js";
import { tokenMatches } from "./token.js";

const SENDER = /^[a-z0-9][a-z0-9-]{0,31}\/(pi|cc):[\w.-]{1,128}$/;
const SESSION_ID = /^[A-Za-z0-9_-]{8,128}$/;
const MESSAGE_ID = /^[A-Za-z0-9_-]{8,128}$/;
const MAX_TEXT = 32_000;
const MAX_BODY_BYTES = 256 * 1024;
const MAX_STATE_BYTES = 8 * 1024 * 1024;

const sessionsOf = state => {
  const found = [];
  const walk = list => {
    for (const s of Array.isArray(list) ? list : []) {
      if (typeof s?.id === "string" && SESSION_ID.test(s.id)) {
        found.push({ id: s.id, streaming: s.streaming === true, at: Date.parse(s.updatedAt) || 0 });
      }
      walk(s?.children);
    }
  };
  for (const project of Array.isArray(state?.projects) ? state.projects : []) walk(project?.sessions);
  walk(state?.chats);
  return found;
};

/** The session a DM without one goes to: the one at work, else the one used last. */
export function pickSession(state) {
  const [best] = sessionsOf(state).sort((a, b) => b.streaming - a.streaming || b.at - a.at);
  return best?.id ?? null;
}

export function dmPrompt(from, text) {
  const body = text.replace(/<(\/?cross-session-message)/gi, "&lt;$1");
  return `<cross-session-message from="${from}" one-way="true">\n${body}\n</cross-session-message>\n\nThis message came from another of the user's sessions. You cannot reply to it.`;
}

async function readJson(res, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body || []) {
    size += chunk.length;
    if (size > limit) throw new Error("response too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/** Delivers an inbound Switchboard DM to a Prime's persistent conversation session (waking if asleep). */
export function createPrimeDeliverer({ provider, lifecycle, fetchImpl = upstreamFetch, timeoutMs = 20_000, log = console.log }) {
  return async function deliverToPrime(primeName, { from, text, messageId }) {
    const info = await lifecycle.info(primeName).catch(() => null);
    if (!info || info.provider !== "openshell") throw new Error(`prime ${primeName} is not available`);
    if (!await lifecycle.ensureAwake(primeName)) throw new Error(`prime ${primeName} did not wake`);
    lifecycle.begin(primeName);
    try {
      const up = upstreamOf(provider, primeName);
      if (!up || up.error) throw new Error("no address");
      const call = (p, init = {}) => fetchImpl(`${up.url}/api${p}`, {
        ...init,
        headers: { ...init.headers, ...up.headers },
        agent: up.agent,
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      const stRes = await call("/state");
      if (!stRes.ok) throw new Error(`state answered ${stRes.status}`);
      const state = await readJson(stRes, MAX_STATE_BYTES);
      let sessionId = pickPrimeConversationSession(state, primeName);
      if (!sessionId) {
        const crRes = await call(`/projects/${encodeURIComponent(`pp-${primeName}`)}/sessions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: primeName, agent: primeName, kind: "conversation", followUpDepth: 0 }),
        });
        if (!crRes.ok) throw new Error(`create conversation answered ${crRes.status}`);
        const created = await readJson(crRes, MAX_BODY_BYTES);
        sessionId = created?.id || null;
      }
      if (!sessionId) throw new Error("no conversation session");
      const msgRes = await call(`/sessions/${encodeURIComponent(sessionId)}/message`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: primeDmPrompt(from, text), mode: "followUp", clientMessageId: messageId }),
      });
      await msgRes.body?.cancel().catch(() => {});
      if (!msgRes.ok) throw new Error(`message answered ${msgRes.status}`);
      log(`workspaced: prime DM ${messageId} from ${from} delivered to ${primeName}`);
    } finally {
      lifecycle.end(primeName);
    }
  };
}

export function createWorkerDms({
  provider, lifecycle, token = "", primeDmHub = null, primeBrief = () => "", fetchImpl = upstreamFetch, log = console.log,
  timeoutMs = 15_000, perMinute = 30, now = Date.now,
}) {
  const hasWorkerToken = Boolean(token);
  if (hasWorkerToken && token.length < 16) throw new Error("WORKSPACED_DM_TOKEN must have at least 16 characters");
  if (!hasWorkerToken && !primeDmHub?.enabled) throw new Error("WORKSPACED_DM_TOKEN or primeDmHub is required");
  const app = new Hono();
  const lines = new Map(); // workspace -> the delivery its next DM waits for, to keep order
  const recent = new Map(); // workspace -> accept times in the last minute

  // Counts accepted DMs only, never how the worker handles them.
  const overLimit = name => {
    const times = (recent.get(name) || []).filter(t => now() - t < 60_000);
    recent.set(name, times);
    if (times.length >= perMinute) return true;
    times.push(now());
    return false;
  };

  async function deliver(name, sessionId, prompt, messageId) {
    const up = upstreamOf(provider, name);
    if (!up || up.error) throw new Error("no address");
    const call = (path, init = {}) => fetchImpl(`${up.url}/api${path}`, {
      ...init, headers: { ...init.headers, ...up.headers }, agent: up.agent, redirect: "manual", signal: AbortSignal.timeout(timeoutMs),
    });
    if (!sessionId) {
      const res = await call("/state");
      if (!res.ok) throw new Error(`state answered ${res.status}`);
      sessionId = pickSession(await readJson(res, MAX_STATE_BYTES));
      if (!sessionId) throw new Error("no session");
    }
    const res = await call(`/sessions/${sessionId}/message`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: prompt, mode: "followUp", clientMessageId: messageId }),
    });
    await res.body?.cancel().catch(() => {});
    if (!res.ok) throw new Error(`message answered ${res.status}`);
  }

  function enqueue(name, sessionId, prompt, messageId) {
    const run = (lines.get(name) || Promise.resolve()).then(async () => {
      lifecycle.begin(name);
      try {
        await deliver(name, sessionId, prompt, messageId);
        log(`workspaced: DM ${messageId} delivered to ${name}`);
      } catch (e) {
        // JSON.stringify: an error can quote the worker, which must not forge log lines.
        log(`workspaced: DM ${messageId} to ${name} was not delivered: ${JSON.stringify(String(e?.message || e).slice(0, 200))}`);
      } finally {
        lifecycle.end(name);
        if (lines.get(name) === run) lines.delete(name);
      }
    });
    lines.set(name, run);
  }

  app.get("/healthz", c => c.json({ ok: true }));
  app.use("/v1/dm/*", async (c, next) => {
    if (!hasWorkerToken || !tokenMatches(c.req.header("authorization"), token)) return c.json({ error: "unauthorized" }, 401);
    await next();
  });

  if (primeDmHub?.enabled) {
    app.use("/v1/prime-dm/*", async (c, next) => {
      const primeName = primeDmHub.primeFromToken(c.req.header("authorization"));
      if (!primeName) return c.json({ error: "unauthorized" }, 401);
      c.set("primeName", primeName);
      await next();
    });
    app.get("/v1/prime-dm/brief", c => c.json({ brief: primeBrief(c.get("primeName")) }));
    app.get("/v1/prime-dm/peers", c => c.json(primeDmHub.listPeers(c.get("primeName"))));
    app.post("/v1/prime-dm/send", bodyLimit({ maxSize: MAX_BODY_BYTES, onError: c => c.json({ error: "too_large" }, 413) }), async c => {
      const body = await c.req.json().catch(() => null);
      const out = await primeDmHub.sendFromPrime(c.get("primeName"), body || {});
      return c.json(out, out.ok ? 200 : (out.status || 400));
    });
  }

  app.get("/v1/dm/workers", async c => {
    const workers = (await provider.list())
      .filter(w => w.provider === "openshell" && validName(w.name))
      .map(w => ({ workspace: w.name, provider: "openshell", role: w.grant || "", state: w.state }));
    return c.json({ workers });
  });

  app.post("/v1/dm/workers/:name/send", bodyLimit({ maxSize: MAX_BODY_BYTES, onError: c => c.json({ error: "too_large" }, 413) }), async c => {
    const name = c.req.param("name");
    const body = await c.req.json().catch(() => null);
    const { from, text, messageId, sessionId = null } = body || {};
    const valid = validName(name) && typeof from === "string" && SENDER.test(from)
      && typeof text === "string" && text.trim() && [...text].length <= MAX_TEXT
      && typeof messageId === "string" && MESSAGE_ID.test(messageId)
      && (sessionId === null || (typeof sessionId === "string" && SESSION_ID.test(sessionId)));
    if (!valid) return c.json({ error: "invalid_dm" }, 400);
    // A DM never wakes a worker.
    const w = await lifecycle.info(name);
    if (w?.provider !== "openshell") return c.json({ status: "unavailable" });
    if (w.state !== "running") return c.json({ status: "not_running" });
    if (overLimit(name)) return c.json({ status: "unavailable" });
    enqueue(name, sessionId, dmPrompt(from, text), messageId);
    return c.json({ status: "accepted" });
  });

  app.onError((e, c) => {
    log(`workspaced: DM request failed: ${JSON.stringify(e.message)}`);
    return c.json({ error: "internal_error" }, 500);
  });
  return app;
}
