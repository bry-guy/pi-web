import "./shell.js";
import "./thread.js";
import "./dialogs.js";
import "./prime-panel.js";
import "./session-picker.js";
import "./project-menu.js";
import "./machine-panel.js";
import "./role-panel.js";
import "./new-panel.js";
import "./browse-panel.js";
import { settingsRoute } from "./settings.js";
import "./files.js";
import "./repo-picker.js";
import "./app.js";
import { connectSSE, openTranscript, paintCachedState, refreshPrimes, refreshState, resumeConnection } from "./api.js";
import { store } from "./store.js";
import { startPush } from "./push.js";
import { openSavedSelectionEarly, restoreLastSelection, selectChat, selectSession, selectSessionById, urlSessionId, mobile, restoreUrl } from "./shell.js";

let updateReloadRequested = false;

async function loadUiConfig() {
  try {
    const boot = globalThis.__piBoot?.uiConfig;
    if (globalThis.__piBoot) delete globalThis.__piBoot.uiConfig;
    const response = (boot ? await boot : null) || await fetch("ui-config.json", { cache: "no-store" });
    if (!response.ok) return;
    const config = await response.json();
    if (config && typeof config === "object" && !Array.isArray(config)) store.set({ uiConfig: config });
  } catch {
    // The UI remains compatible with deployments that predate this endpoint.
  }
}

async function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  try {
    const registration = await navigator.serviceWorker.register("./sw.js", { scope: "./" });
    const announceUpdate = worker => {
      if (navigator.serviceWorker.controller && worker) store.set({ updateAvailable: true });
    };
    if (registration.waiting) announceUpdate(registration.waiting);
    registration.addEventListener("updatefound", () => {
      const worker = registration.installing;
      worker?.addEventListener("statechange", () => {
        if (worker.state === "installed") announceUpdate(worker);
      });
    });
    window.__piApplyUpdate = () => {
      updateReloadRequested = true;
      registration.waiting?.postMessage({ type: "SKIP_WAITING" });
      if (!registration.waiting) location.reload();
    };
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (updateReloadRequested) location.reload();
    });
  } catch {
    // The app remains fully usable when service workers are unavailable.
  }
}

window.addEventListener("offline", () => store.set({ offline: true, reconnecting: false }));
window.addEventListener("online", resumeConnection);
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") resumeConnection(); });
window.addEventListener("pageshow", e => { if (e.persisted) resumeConnection(); });
// Back and Forward between sessions: open the one the URL names (a removed one leaves the view as it is).
window.addEventListener("popstate", () => {
  const id = urlSessionId();
  if (!id || id === store.activeKey()) return;
  // On a phone Back only closes what is on top (a file, steps, settings). Elsewhere, a conversation closed since stays closed.
  if (mobile() || !selectSessionById(id, { history: "none" })) restoreUrl();
});
paintCachedState();
const uiConfig = loadUiConfig();
void registerServiceWorker();
void startPush();
connectSSE();
const earlyId = openSavedSelectionEarly();
try {
  await Promise.all([uiConfig, refreshState(), refreshPrimes({ force: true })]);
} catch {
  // PiApp renders the fatal restart prompt from store.state.fatalError.
}

// Open the session the URL names, else the last selected one; fall back to the most recent chat, then a project session.
// Startup selections replace the URL rather than adding Back steps.
const s = store.state;
const startup = { history: "replace" };
const urlId = urlSessionId();
if (!s.fatalError && store.activeKey() && store.activeKey() !== earlyId) {
  // The user picked another conversation while startup state was loading; keep it.
} else if (!s.fatalError && urlId && urlId !== earlyId && selectSessionById(urlId, startup)) {
  // The URL named a conversation other than the saved one, and it still exists.
} else if (!s.fatalError && earlyId && restoreLastSelection({ ...startup, skipTranscript: true })) {
  // Saved conversation still exists; openSavedSelectionEarly() already started its transcript load.
} else if (!s.fatalError && earlyId && store.activeKey() === earlyId) {
  // Saved conversation was closed or moved: drop the stale early selection, then fall back.
  store.set({ chatId: null, sessionId: null, projectId: null, model: s.effectiveDefaultModel || null, requestedModel: null, modelFallback: false, modelUnavailable: false });
  if (s.chats[0]) selectChat(s.chats[0].id, startup);
} else if (!s.fatalError && !restoreLastSelection(startup) && s.chats[0]) selectChat(s.chats[0].id, startup);
// A deep link such as #settings/workers or ?prime=labrat opens after the startup selection above.
const primeParam = new URLSearchParams(location.search).get("prime")?.trim() || "";
const route = settingsRoute(location.hash);
if (route) store.set(route);
else if (!s.fatalError && primeParam) store.set({ primePanelAgent: primeParam });
else if (!s.fatalError && !store.activeKey()) {
  const p = s.projects[0];
  if (p?.sessions[0]) { store.state.openTree[p.id] = true; selectSession(p.id, p.sessions[0].id, startup); }
  else store.notify("state");
}
