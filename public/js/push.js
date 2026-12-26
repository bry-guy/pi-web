// Notifications for this device: signing it up, and telling the server while it is on screen so it isn't notified then.
import { api, refreshState } from "./api.js";
import { store } from "./store.js";
import { selectSessionById } from "./shell.js";

const MODE_KEY = "pi-web:push-mode";
const PRESENCE_MS = 30_000;
let endpoint = null;

const supported = () => "serviceWorker" in navigator && "PushManager" in globalThis && "Notification" in globalThis;
const savedMode = () => { try { return localStorage.getItem(MODE_KEY) || "mine"; } catch { return "mine"; } };
const saveMode = mode => { try { localStorage.setItem(MODE_KEY, mode); } catch { /* storage is optional */ } };
const set = patch => store.set(s => ({ push: { ...s.push, ...patch } }));

function keyBytes(text) {
  const raw = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(raw, ch => ch.charCodeAt(0));
}
const otherKey = (buffer, bytes) => !!buffer && (buffer.byteLength !== bytes.length || new Uint8Array(buffer).some((b, i) => b !== bytes[i]));

async function subscription({ create }) {
  const registration = await navigator.serviceWorker.ready;
  let current = await registration.pushManager.getSubscription();
  if (!current && !create) return null;
  const key = keyBytes((await api.pushKey()).publicKey);
  // A server that lost its keys can't reach a device signed up with the old ones.
  if (current && otherKey(current.options?.applicationServerKey, key)) { await current.unsubscribe(); current = null; }
  return current || registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
}

async function signUp({ create, mode = savedMode() }) {
  const sub = await subscription({ create });
  if (!sub) { set({ status: "off" }); return; }
  await api.pushDevice(sub.toJSON(), mode);
  endpoint = sub.endpoint;
  saveMode(mode);
  set({ status: "on", mode });
  reportPresence();
}

async function run(action) {
  if (store.state.push.busy) return;
  set({ busy: true, error: null, note: null });
  try { await action(); }
  catch (err) { set({ error: err.message || String(err) }); }
  finally { set({ busy: false }); }
}

export const enablePush = () => run(async () => {
  // Safari only asks straight from the tap, so nothing may be awaited before this.
  const permission = await Notification.requestPermission();
  if (permission !== "granted") { set({ status: permission === "denied" ? "blocked" : "off" }); return; }
  // An older service worker still in charge would drop what arrives.
  const registration = await navigator.serviceWorker.ready;
  await registration.update().catch(() => {});
  registration.waiting?.postMessage({ type: "SKIP_WAITING" });
  await signUp({ create: true });
});

export const disablePush = () => run(async () => {
  const sub = await (await navigator.serviceWorker.ready).pushManager.getSubscription();
  if (sub) {
    await api.pushRemove(sub.endpoint);
    await sub.unsubscribe();
  }
  endpoint = null;
  set({ status: "off" });
});

export const setPushMode = mode => run(() => signUp({ create: true, mode }));
export const testPush = () => run(async () => { await api.pushTest(endpoint); set({ note: "Sent. It should arrive in a few seconds." }); });

function reportPresence() {
  if (!endpoint) return;
  void api.pushPresence(endpoint, document.visibilityState === "visible").catch(() => {});
}

async function openSession(id) {
  if (!id) return;
  store.set({ view: "chat" });
  if (selectSessionById(id)) return;
  await refreshState().catch(() => {});
  if (!selectSessionById(id)) store.setError("That session is no longer open.");
}

export async function startPush() {
  if (!supported()) { set({ status: "unsupported" }); return; }
  navigator.serviceWorker.addEventListener("message", e => { if (e.data?.type === "OPEN_SESSION") void openSession(e.data.sessionId); });
  document.addEventListener("visibilitychange", reportPresence);
  setInterval(() => { if (document.visibilityState === "visible") reportPresence(); }, PRESENCE_MS);
  set({ mode: savedMode() });
  if (Notification.permission === "denied") { set({ status: "blocked" }); return; }
  if (Notification.permission !== "granted") { set({ status: "off" }); return; }
  // Signing up again on each start repairs a server that forgot this device.
  try { await signUp({ create: false }); } catch { set({ status: "off" }); }
}
