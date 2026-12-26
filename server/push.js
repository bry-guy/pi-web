// Web Push: tells an installed pi-web that a session has a question or has finished, while nobody is looking at it.
import fs from "node:fs";
import path from "node:path";
import { atomicWrite } from "./credential-store.js";
import { appHome } from "./config.js";

// Endpoints come from browsers, so only real push services are ever called.
const PUSH_HOSTS = [/^web\.push\.apple\.com$/, /\.push\.apple\.com$/, /^fcm\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/, /\.notify\.windows\.com$/];
const MODES = ["questions", "mine", "all"];
const MAX_DEVICES = 20;
const SUBJECT = "https://github.com/bry-guy/pi-web";
// A page on screen reports every 30 seconds.
const PRESENCE_MS = 45_000;
// Right after a start every waiting question looks new; those were already sent before the restart.
const QUIET_START_MS = 20_000;

const failure = (code, message, status = 400) => Object.assign(new Error(message), { code, status });

function checkedSubscription(value) {
  let url;
  try { url = new URL(value?.endpoint); } catch { throw failure("invalid_subscription", "This browser sent no push address."); }
  if (url.protocol !== "https:" || url.port || !PUSH_HOSTS.some(host => host.test(url.hostname))) throw failure("unknown_push_service", `${url.hostname} is not a push service pi-web knows.`);
  const { p256dh, auth } = value.keys || {};
  if (![p256dh, auth].every(key => typeof key === "string" && /^[\w-]{16,200}={0,2}$/.test(key))) throw failure("invalid_subscription", "This browser sent no push keys.");
  return { endpoint: url.href, keys: { p256dh, auth } };
}

export function createPush({ hub, describe = () => null, file = path.join(appHome(), "push.json"), webpush = null, now = Date.now, quietStartMs = QUIET_START_MS, log = console.error }) {
  const startedAt = now();
  const seenAt = new Map(); // endpoint → last time its page was on screen
  const awaited = new Set(); // sessions whose current turn was started from pi-web
  const asked = new Set(); // sessions whose waiting question was already sent
  let state = { vapid: null, devices: [] };
  try {
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    state = { vapid: saved.vapid || null, devices: Array.isArray(saved.devices) ? saved.devices : [] };
  } catch (error) { if (error.code !== "ENOENT") log(`pi-web: could not read push.json (${error.message})`); }
  const save = () => atomicWrite(file, state);
  const library = async () => (webpush ??= await import("web-push"));

  async function publicKey() {
    if (!state.vapid) {
      const vapid = (await library()).generateVAPIDKeys();
      // Another request may have made them meanwhile; a second pair would break the first one's devices.
      if (!state.vapid) { state.vapid = vapid; save(); }
    }
    return state.vapid.publicKey;
  }

  function subscribe(subscription, mode) {
    const device = { ...checkedSubscription(subscription), mode: MODES.includes(mode) ? mode : "mine" };
    state.devices = [...state.devices.filter(d => d.endpoint !== device.endpoint), device].slice(-MAX_DEVICES);
    save();
    return { mode: device.mode };
  }

  function unsubscribe(endpoint) {
    const left = state.devices.filter(d => d.endpoint !== endpoint);
    if (left.length === state.devices.length) return;
    state.devices = left;
    seenAt.delete(endpoint);
    save();
  }

  const presence = (endpoint, visible) => { if (visible && state.devices.some(d => d.endpoint === endpoint)) seenAt.set(endpoint, now()); else seenAt.delete(endpoint); };

  async function deliver(device, message) {
    try {
      await (await library()).sendNotification({ endpoint: device.endpoint, keys: device.keys }, JSON.stringify(message), {
        vapidDetails: { subject: SUBJECT, ...state.vapid }, TTL: 6 * 3600, urgency: "high", timeout: 10_000,
      });
    } catch (error) {
      // The device turned notifications off or removed the app.
      if (error.statusCode === 404 || error.statusCode === 410) unsubscribe(device.endpoint);
      else log(`pi-web: a notification was not delivered (${error.statusCode || error.message})`);
      throw error;
    }
  }

  function notify(sessionId, modes, body) {
    if (now() - startedAt < quietStartMs) return;
    const devices = state.devices.filter(d => modes.includes(d.mode) && !(now() - (seenAt.get(d.endpoint) ?? -Infinity) < PRESENCE_MS));
    if (!devices.length) return;
    const session = describe(sessionId) || {};
    const where = [session.project, session.device].filter(Boolean).join(" · ");
    const message = { sessionId, title: session.title || "pi", body: [String(body).slice(0, 300), where].filter(Boolean).join("\n") };
    for (const device of devices) void deliver(device, message).catch(() => {});
  }

  function question(sessionId, text) {
    if (asked.has(sessionId)) return; // questions are repeated whenever a page opens the session
    asked.add(sessionId);
    notify(sessionId, MODES, text || "Has a question for you");
  }

  hub.listen(evt => {
    const id = evt.sessionId;
    if (evt.type === "remote_sessions") {
      for (const s of evt.sessions || []) {
        if (!s.waiting) asked.delete(s.id);
        else if (s.waitingDialog) question(s.id, s.waitingDialog);
      }
    } else if (!id || evt.watch) return;
    else if (evt.type === "extension_ui_request") question(id, evt.title || evt.message);
    else if (evt.type === "extension_ui_resolved") asked.delete(id);
    else if (evt.type === "turn_end" && !evt.willRetry) {
      const mine = awaited.delete(id);
      asked.delete(id);
      if (evt.reason === "stopped") return;
      // A prime's own runs report elsewhere; they only count when the user wrote to them here.
      if (!mine && describe(id)?.background) return;
      notify(id, mine ? ["mine", "all"] : ["all"], evt.error ? `Stopped: ${evt.error}` : evt.ok === false ? "Stopped with an error" : "Finished");
    }
  });

  return {
    publicKey, subscribe, unsubscribe, presence,
    hasDevices: () => state.devices.length > 0,
    /** The user is waiting on this session's turn. Returns an undo, for a message that was refused. */
    expect(sessionId) {
      if (!sessionId || awaited.has(sessionId)) return () => {};
      awaited.add(sessionId);
      return () => awaited.delete(sessionId);
    },
    async test(endpoint) {
      const device = state.devices.find(d => d.endpoint === endpoint);
      if (!device) throw failure("not_subscribed", "This device is not signed up for notifications.", 404);
      await deliver(device, { title: "pi", body: "Notifications work on this device." });
    },
  };
}

export function registerPushRoutes(api, push) {
  // The user is waiting on a session they wrote to, answered, or started here.
  const wrote = async (c, next) => {
    if (c.req.method !== "POST") return next();
    const undo = push.expect(c.req.param("id")); // before the answer: a short turn can end first
    await next();
    if (!c.res.ok) undo();
  };
  api.use("/sessions/:id/message", wrote);
  api.use("/sessions/:id/extension-ui/:requestId", wrote);
  api.use("/roles/runs/:id", async (c, next) => {
    await next();
    if (c.res.ok) push.expect((await c.res.clone().json().catch(() => null))?.run?.sessionId);
  });

  const guarded = fn => async c => {
    try { return c.json(await fn(await c.req.json().catch(() => ({})))); }
    catch (error) {
      if (error.status) return c.json({ error: error.code, message: error.message }, error.status);
      return c.json({ error: "push_failed", message: `The push service refused it (${error.statusCode || error.message}).` }, 502);
    }
  };
  api.get("/push", async c => c.json({ publicKey: await push.publicKey() }));
  api.put("/push/device", guarded(body => push.subscribe(body.subscription, body.mode)));
  api.delete("/push/device", guarded(body => { push.unsubscribe(body.endpoint); return { ok: true }; }));
  api.post("/push/presence", guarded(body => { push.presence(body.endpoint, body.visible === true); return { ok: true }; }));
  api.post("/push/test", guarded(async body => { await push.test(body.endpoint); return { ok: true }; }));
}
