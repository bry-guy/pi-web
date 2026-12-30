import { api, refreshState, refreshWorkers } from "./api.js";
import { beginOperation, completeOperation } from "./operations.js";
import { SHOW_HIDDEN_FILES_KEY, setHTML, store } from "./store.js";
import { esc, icon } from "./shell.js";
import { disablePush, enablePush, setPushMode, testPush } from "./push.js";
import { operationFeedback, workerErrorMessage } from "./panel-utils.js";
import { Usage } from "./usage.js";
import { Diagnostics } from "./diagnostics.js";
import { workerAction as runWorkerAction, workerCard } from "./workers.js";


/* ---------------- settings ---------------- */
const CATEGORIES = [
  ["providers", "Providers"],
  ["usage", "Usage"],
  ["pi", "Pi"],
  ["workers", "Workers"],
  ["sync", "Sync"],
  ["repositories", "Repositories"],
  ["defaults", "Defaults"],
  ["notifications", "Notifications"],
  ["appearance", "Appearance"],
  ["diagnostics", "Diagnostics"],
];
// Pages under a category: not in the list, and their Back returns to the parent.
const SUBPAGES = { extensions: ["pi", "Extensions"], skills: ["pi", "Skills"] };
const CATEGORY_IDS = new Set([...CATEGORIES.map(([id]) => id), ...Object.keys(SUBPAGES)]);
const DEFAULT_CATEGORY = "providers";
// A login whose redirect goes to localhost on the server: the browser can't reach it, so the user pastes the URL.
const pastesLocalhostCallback = flow => flow.notification?.type === "auth_url" && /^https?:\/\/(?:localhost|127\.0\.0\.1)[:/]/.test(flow.prompt?.placeholder || "");
const SUBSCRIPTION_NAMES = { anthropic: "Claude", openai: "ChatGPT", "openai-codex": "ChatGPT (Codex)", "google-ai-ultra": "Google AI Ultra", antigravity: "Antigravity" };
const WORKERS_POLL_MS = 5_000;

// #settings is the category list; #settings/<category> is one page.
export function settingsRoute(hash) {
  const match = /^#settings(?:\/([a-z]+))?$/.exec(hash);
  const id = match?.[1];
  return match ? { view: "settings", settingsCategory: CATEGORY_IDS.has(id) ? id : null } : null;
}
const settingsHash = (open, category) => !open ? "" : category ? `#settings/${category}` : "#settings";

class PiSettings extends HTMLElement {
  connectedCallback() {
    this.feedback = null;
    this.usage = new Usage(() => this.render());
    this.diagnostics = new Diagnostics(() => this.render());
    this.drafts = new Map();
    this.detailsOpen = new Map();
    this.workerResults = null;
    this.resettingInteraction = true;
    this.settingsOpen = store.state.view === "settings";
    this.onDocumentKeydown = e => {
      if (e.key === "Escape" && store.state.view === "settings"
        && !store.state.logsOpen && !store.state.repoPickerOpen && !store.state.sessionPicker && !store.state.projectMenu
        && !store.state.confirm) {
        e.preventDefault();
        store.set({ view: "chat", settingsCategory: null });
      }
    };
    document.addEventListener("keydown", this.onDocumentKeydown);
    this.onPopState = () => {
      const route = settingsRoute(location.hash);
      if (route) store.set(route);
      else if (store.state.view === "settings") store.set({ view: "chat", settingsCategory: null });
    };
    window.addEventListener("popstate", this.onPopState);
    this.onVisibility = () => this.syncWorkers();
    document.addEventListener("visibilitychange", this.onVisibility);
    this.unsub = store.subscribe(w => {
      if (w !== "state") return;
      const settingsOpen = store.state.view === "settings";
      if (settingsOpen !== this.settingsOpen) {
        this.resetDrafts();
        this.resettingInteraction = true;
        this.__html = null;
      }
      this.syncHash(this.settingsOpen, settingsOpen);
      this.settingsOpen = settingsOpen;
      this.render();
    });
    this.addEventListener("click", e => this.onClick(e));
    this.addEventListener("input", e => this.trackDraft(e.target));
    this.addEventListener("change", e => {
      this.trackDraft(e.target);
      if (e.target.matches("[data-setting='defaultThinkingLevel']")) void this.saveDefaultThinking(e.target.value);
    });
    this.addEventListener("keydown", e => {
      if (e.key === "Enter" && e.target.matches(".repos-root-input")) {
        e.preventDefault();
        this.saveReposRoot();
      }
    });
    this.render();
  }
  disconnectedCallback() {
    this.resetDrafts();
    this.resettingInteraction = true;
    this.settingsOpen = false;
    this.__html = null;
    this.unsub?.();
    document.removeEventListener("keydown", this.onDocumentKeydown);
    window.removeEventListener("popstate", this.onPopState);
    document.removeEventListener("visibilitychange", this.onVisibility);
    clearTimeout(this.flowTimer);
    clearTimeout(this.feedbackTimer);
    clearInterval(this.workersTimer);
    this.workersTimer = null;
    this.usage.stop();
    this.diagnostics.stop();
  }
  // Opening pushes a history entry, moving between pages replaces it, and closing
  // goes back over it, so Back leaves Settings in one step.
  syncHash(wasOpen, open) {
    if (!wasOpen && !open) return;
    const hash = settingsHash(open, store.state.settingsCategory);
    if (location.hash === hash) return;
    const url = `${location.pathname}${location.search}${hash}`;
    if (open && !wasOpen) history.pushState({ piSettings: true }, "", url);
    else if (open) history.replaceState(history.state, "", url);
    else if (history.state?.piSettings) history.back();
    else history.replaceState(null, "", url);
  }
  // Workers refresh while their page is visible and stop when it is hidden or left.
  syncWorkers() {
    const active = store.state.view === "settings" && store.state.settingsCategory === "workers" && document.visibilityState === "visible";
    if (active && !this.workersTimer) {
      void refreshWorkers();
      this.workersTimer = setInterval(() => void refreshWorkers(), WORKERS_POLL_MS);
    } else if (!active && this.workersTimer) {
      clearInterval(this.workersTimer);
      this.workersTimer = null;
    }
  }
  resetDrafts() {
    this.drafts = new Map();
    this.detailsOpen = new Map();
    this.workerResults = null;
    this.busyActions = new Set();
  }
  isBusy(key) { return !!this.busyActions?.has(key); }
  setBusy(key, active) {
    this.busyActions ||= new Set();
    if (active) this.busyActions.add(key);
    else this.busyActions.delete(key);
    this.render();
  }
  settingKey(control) {
    if (control?.matches?.(".repos-root-input")) return "reposRoot";
    if (control?.matches?.("[data-setting]") && !control.matches("[data-auth-input]")) return control.dataset.setting;
    return null;
  }
  settingControl(key) {
    return [...this.querySelectorAll("[data-setting], .repos-root-input")].find(control => this.settingKey(control) === key);
  }
  settingValue(control) {
    return control.type === "checkbox" ? control.checked : control.value;
  }
  trackDraft(control) {
    const key = this.settingKey(control);
    if (key && !control.disabled) this.drafts.set(key, this.settingValue(control));
  }
  captureDrafts() {
    for (const key of this.drafts.keys()) {
      const control = this.settingControl(key);
      if (control) this.drafts.set(key, this.settingValue(control));
    }
  }
  snapshotDrafts(keys) {
    const values = new Map();
    for (const key of keys) {
      const control = this.settingControl(key);
      if (control) values.set(key, this.settingValue(control));
    }
    return { drafts: this.drafts, values };
  }
  clearDrafts(snapshot) {
    if (!snapshot || snapshot.drafts !== this.drafts) return;
    this.captureDrafts();
    let changed = false;
    for (const [key, value] of snapshot.values) {
      if (this.drafts.has(key) && Object.is(this.drafts.get(key), value)) {
        this.drafts.delete(key);
        changed = true;
      }
    }
    if (changed) this.__html = null;
  }
  setFeedback(message, kind = "success") {
    this.feedback = { message, kind };
    clearTimeout(this.feedbackTimer);
    this.feedbackTimer = setTimeout(() => {
      this.feedback = null;
      this.render();
    }, 3500);
    this.render();
  }
  async onClick(e) {
    if (e.target.closest("[data-act='close-settings']")) { store.set({ view: "chat", settingsCategory: null }); return; }
    const category = e.target.closest("[data-settings-category]");
    if (category) { store.set({ settingsCategory: category.dataset.settingsCategory }); return; }
    if (e.target.closest("[data-act='settings-list']")) { store.set({ settingsCategory: null }); return; }
    if (e.target.closest("[data-act='open-logs']")) { store.set({ logsOpen: true, logsError: null }); return; }
    const theme = e.target.closest("[data-theme-choice]");
    if (theme) {
      const value = theme.dataset.themeChoice;
      document.documentElement.dataset.theme = value;
      try { localStorage.setItem("pi-theme", value); } catch { /* storage is optional */ }
      for (const b of this.querySelectorAll("[data-theme-choice]")) b.setAttribute("aria-pressed", String(b === theme));
      return;
    }
    if (e.target.closest("[data-act='toggle-push']")) { void (store.state.push.status === "on" ? disablePush() : enablePush()); return; }
    if (e.target.closest("[data-act='test-push']")) { void testPush(); return; }
    const pushMode = e.target.closest("[data-push-mode]");
    if (pushMode) { void setPushMode(pushMode.dataset.pushMode); return; }
    if (e.target.closest("[data-act='toggle-hidden-files']")) {
      const show = store.state.showHiddenFiles === false;
      try { localStorage.setItem(SHOW_HIDDEN_FILES_KEY, String(show)); } catch { /* storage is optional */ }
      store.set({ showHiddenFiles: show });
      return;
    }
    if (e.target.closest("[data-act='refresh-usage']")) { void this.usage.load(true); this.render(); return; }
    if (e.target.closest("[data-act='save-repos-root']")) return this.saveReposRoot();
    if (e.target.closest("[data-act='save-repository-settings']")) return this.saveRepositorySettings();
    if (e.target.closest("[data-act='save-sync-settings']")) return this.saveSyncSettings();
    if (e.target.closest("[data-act='save-pi-configuration']")) return this.savePiConfiguration();
    if (e.target.closest("[data-act='open-github-picker']")) return this.openGithubPicker();
    if (e.target.closest("[data-github-logout]")) return this.logoutGithub();
    if (e.target.closest("[data-act='reload-all-workers']")) return this.reloadAllWorkers();
    const workerAction = e.target.closest("[data-act$='-worker']");
    if (workerAction) return runWorkerAction(workerAction.dataset.act, workerAction.dataset.name, workerAction.dataset.pinned === "1", (message, kind) => this.setFeedback(message, kind));
    const login = e.target.closest("[data-auth-login]");
    if (login) return this.startAuth(login.dataset.authLogin, login.dataset.authType);
    const logout = e.target.closest("[data-auth-logout]");
    if (logout) return this.logoutProvider(logout.dataset.authLogout);
    if (e.target.closest("[data-auth-cancel]")) return this.cancelAuth();
    if (e.target.closest("[data-auth-submit]")) return this.submitAuth();
  }
  async saveReposRoot() {
    if (this.isBusy("save-repos-root")) return;
    const input = this.querySelector(".repos-root-input");
    if (!input) return;
    const snapshot = this.snapshotDrafts(["reposRoot"]);
    const value = input.value.trim() || null;
    const previous = store.state.reposRoot;
    this.setBusy("save-repos-root", true);
    try {
      const result = await api.settings(undefined, value);
      store.set({ reposRoot: result.reposRoot || null, reposRootSource: result.reposRootSource || "default", repos: [] });
      this.clearDrafts(snapshot);
      this.setFeedback("Repository path saved.");
    } catch (err) {
      store.set({ reposRoot: previous });
      this.setFeedback(`Repository path failed: ${err.error || err.message || err}`, "error");
    } finally {
      this.setBusy("save-repos-root", false);
    }
  }
  async saveDefaultThinking(level) {
    const snapshot = this.snapshotDrafts(["defaultThinkingLevel"]);
    const previous = store.state.defaultThinkingLevel;
    try {
      const result = await api.settingsPatch({ defaultThinkingLevel: level || null });
      store.set({ defaultThinkingLevel: result.defaultThinkingLevel || level });
      this.clearDrafts(snapshot);
      this.setFeedback("Default thinking mode saved.");
    } catch (err) {
      store.set({ defaultThinkingLevel: previous });
      this.setFeedback(`Default thinking mode failed: ${err.error || err.message || err}`, "error");
    }
  }
  async saveSyncSettings() {
    if (this.isBusy("save-sync-settings")) return;
    const syncSettings = store.state.settings?.sync || {};
    const patch = { sync: {} };
    if (syncSettings.serverUrl?.editable !== false) patch.sync.serverUrl = this.querySelector("[data-setting='syncServerUrl']")?.value.trim() || null;
    const choice = name => { const v = this.querySelector(`[data-setting='${name}']`)?.value; return v ? v : null; };
    if (syncSettings.allConversations?.editable !== false) { const v = choice("syncAllConversations"); patch.sync.allConversations = v; }
    patch.sync.code = choice("syncCode");
    const snapshot = this.snapshotDrafts(Object.keys(patch.sync).map(key => ({ serverUrl: "syncServerUrl", allConversations: "syncAllConversations", code: "syncCode" })[key]));
    this.setBusy("save-sync-settings", true);
    try {
      await api.settingsPatch(patch);
      await refreshState();
      this.clearDrafts(snapshot);
      this.setFeedback("Synchronization settings saved.");
    } catch (err) {
      const message = err.error === "setting_overridden"
        ? "One or more synchronization settings are deployment-controlled."
        : `Synchronization settings failed: ${err.error || err.message || err}`;
      this.setFeedback(message, "error");
    } finally {
      this.setBusy("save-sync-settings", false);
    }
  }
  async saveRepositorySettings() {
    if (this.isBusy("save-repository-settings")) return;
    const patch = {};
    if (store.state.settings?.defaultRepositorySource?.editable !== false) patch.defaultRepositorySource = this.querySelector("[data-setting='defaultRepositorySource']")?.value;
    if (store.state.settings?.githubOwner?.editable !== false) patch.githubOwner = this.querySelector("[data-setting='githubOwner']")?.value.trim() || null;
    if (!Object.keys(patch).length) return;
    const snapshot = this.snapshotDrafts(Object.keys(patch));
    this.setBusy("save-repository-settings", true);
    try {
      await api.settingsPatch(patch);
      await refreshState();
      this.clearDrafts(snapshot);
      this.setFeedback("Repository settings saved.");
    } catch (err) {
      const message = err.error === "invalid_github_owner"
        ? "Enter a valid GitHub user or organization name."
        : `Repository settings failed: ${err.error || err.message || err}`;
      this.setFeedback(message, "error");
    } finally {
      this.setBusy("save-repository-settings", false);
    }
  }
  async savePiConfiguration() {
    if (this.isBusy("save-pi-configuration")) return;
    const lines = selector => (this.querySelector(selector)?.value || "")
      .split("\n").map(value => value.trim()).filter(Boolean);
    const current = store.state.piConfiguration?.config || {};
    const profile = this.querySelector("[data-setting='piProfile']")?.value.trim() || null;
    const pi = {
      profile,
      profileSource: profile ? "explicit" : current.profileSource === "disabled" ? "disabled" : "auto",
      packages: lines("[data-setting='piPackages']"),
      extensions: lines("[data-setting='piExtensions']"),
    };
    const snapshot = this.snapshotDrafts(["piProfile", "piPackages", "piExtensions"]);
    await this.applyPiConfiguration(pi, "applied", snapshot);
  }
  async applyPiConfiguration(pi, verb, snapshot) {
    if (this.isBusy("save-pi-configuration")) return;
    this.setBusy("save-pi-configuration", true);
    const operation = beginOperation("pi-profile", "Apply Pi resources", "", "Request started.");
    try {
      const result = await api.settingsPatch({ pi, operationId: operation.id, activeSessionId: store.activeKey() });
      completeOperation(operation, result);
      const profileError = result.piConfiguration?.profile?.error;
      try {
        await refreshState();
        if (!profileError) this.clearDrafts(snapshot);
      } catch (err) {
        store.setError(`Could not refresh Pi resource state: ${err.message || err}`);
      }
      const message = profileError
        ? `Pi configuration ${verb}, but the profile could not be loaded: ${profileError}`
        : `Pi profile ${verb}. Resources are active for the selected session and load for other sessions when they open.`;
      this.setFeedback(message, profileError ? "error" : "success");
    } catch (err) {
      completeOperation(operation, {}, err);
      const message = err.error === "pi_configuration_busy"
        ? "Stop active sessions before changing Pi extensions."
        : `Pi configuration failed: ${err.error || err.message || err}`;
      this.setFeedback(message, "error");
    } finally {
      this.setBusy("save-pi-configuration", false);
    }
  }
  async reloadAllWorkers() {
    if (this.isBusy("reload-all-workers")) return;
    this.setBusy("reload-all-workers", true);
    try {
      this.workerResults = (await api.reloadWorkspaces()).results;
    } catch (err) {
      this.workerResults = null;
      this.setFeedback(`Reload failed: ${workerErrorMessage(err)}`, "error");
    } finally {
      this.setBusy("reload-all-workers", false);
    }
    await refreshWorkers();
  }
  async startAuth(providerId, type) {
    const busyKey = `auth:${providerId}:${type}`;
    if (this.flow || this.isBusy(busyKey)) return;
    this.setBusy(busyKey, true);
    try {
      const result = await api.authStart(providerId, type);
      this.flow = result.flow;
      this.render();
      void this.pollAuth(this.flow.id);
    } catch (err) {
      store.setError(`Provider login failed: ${err.error || err.message || err}`);
    } finally {
      this.setBusy(busyKey, false);
    }
  }
  async pollAuth(id) {
    clearTimeout(this.flowTimer);
    try {
      const result = await api.authFlow(id);
      if (!this.flow || this.flow.id !== id) return;
      this.flow = result.flow;
      this.render();
      if (this.flow.state === "complete") {
        this.flow = null;
        await refreshState();
        store.setError("Provider connected.", 2200);
        return;
      }
      if (["error", "cancelled"].includes(this.flow.state)) {
        const message = this.flow.error?.message || "Provider login did not complete.";
        this.flow = null;
        store.setError(message);
        return;
      }
      this.flowTimer = setTimeout(() => this.pollAuth(id), 1000);
    } catch (err) {
      this.flow = null;
      store.setError(`Provider login status failed: ${err.error || err.message || err}`);
    }
  }
  async submitAuth() {
    const prompt = this.flow?.prompt;
    if (!this.flow || !prompt) return;
    const input = this.querySelector("[data-auth-input]");
    const value = input?.value || "";
    if (input && prompt.type === "secret") input.value = "";
    try {
      const result = await api.authInput(this.flow.id, prompt.id, value);
      this.flow = result.flow;
      this.render();
    } catch (err) {
      store.setError(`Provider input failed: ${err.error || err.message || err}`);
    }
  }
  async cancelAuth() {
    const id = this.flow?.id;
    if (!id) return;
    clearTimeout(this.flowTimer);
    try { await api.authCancel(id); } catch { /* terminal cancellation is best effort */ }
    this.flow = null;
    this.render();
  }
  async logoutProvider(providerId) {
    try {
      await api.providerLogout(providerId);
      await refreshState();
      store.setError("Provider disconnected.", 2200);
    } catch (err) {
      store.setError(`Provider logout failed: ${err.error || err.message || err}`);
    }
  }
  openGithubPicker() {
    const github = store.state.repositorySources?.sources?.find(source => source.id === "github");
    store.set({ repoPickerOpen: true, repoPickerSource: "github" });
    // A Settings action labelled “Sign in” must actually begin sign-in. The
    // picker owns the Device Flow display and polling, so defer until it has
    // rendered in its GitHub source state.
    if (github?.configured && !github.authenticated) {
      queueMicrotask(() => { void document.querySelector("pi-repo-picker")?.startGithubLogin(); });
    }
  }
  async logoutGithub() {
    try {
      await api.githubLogout();
      await refreshState();
      store.setError("GitHub disconnected.", 2200);
    } catch (err) {
      store.setError(`GitHub disconnect failed: ${err.error || err.message || err}`);
    }
  }
  // One row per way of signing in: a provider with a subscription and an API key appears in both groups.
  providerRow(provider, method, showError) {
    const subscription = !!method?.subscription;
    const title = subscription ? SUBSCRIPTION_NAMES[provider.id] || provider.name : provider.name;
    const active = provider.configured && (!method || (provider.authType ? provider.authType === method.id : !subscription));
    const fromEnvironment = provider.source === "environment";
    const models = provider.availableModels || 0;
    const status = active
      ? `${fromEnvironment ? "From environment" : "Connected"} · ${models} model${models === 1 ? "" : "s"}`
      : method?.label && method.label !== title ? method.label : "Not connected";
    const actions = [];
    if (method && !fromEnvironment && (!active || provider.error)) {
      const starting = this.isBusy(`auth:${provider.id}:${method.id}`);
      const text = starting ? "Starting…" : active ? "Reconnect" : subscription ? "Sign in" : "Add key";
      actions.push(`<button class="settings-action" data-auth-login="${esc(provider.id)}" data-auth-type="${esc(method.id)}" title="${text}" ${starting ? `disabled aria-busy="true"` : ""}>${text}</button>`);
    }
    if (active && provider.canLogout) actions.push(`<button class="settings-action quiet" data-auth-logout="${esc(provider.id)}">${subscription ? "Sign out" : "Remove key"}</button>`);
    return `<div class="settings-row provider-row">
      <span class="status-dot ${active ? "" : "off"}" role="img" aria-label="${active ? "Connected" : "Not connected"}"></span>
      <div class="sr-main"><div class="sr-title">${esc(title)}</div><div class="sr-sub">${esc(status)}</div>
        ${showError && provider.error ? `<div class="provider-error">${esc(provider.error.message || "Provider status unavailable.")}</div>` : ""}</div>
      ${actions.length ? `<div class="provider-actions">${actions.join("")}</div>` : ""}
    </div>`;
  }
  authFlowCard() {
    const flow = this.flow;
    if (!flow) return "";
    const renderInfoNote = item => {
      const links = (item.links || []).map(link => ` <a href="${esc(link.url)}" target="_blank" rel="noopener">${esc(link.label || "Open link")}</a>`).join("");
      return `<div class="auth-note">${esc(item.message)}${links}</div>`;
    };
    const note = flow.notification;
    let notification = "";
    if (note?.type === "auth_url") notification = `<div class="auth-note">${esc(note.instructions || "Complete login in your browser.")} <a href="${esc(note.url)}" target="_blank" rel="noopener">Open authorization page</a></div>`;
    else if (note?.type === "device_code") notification = `<div class="auth-device"><div>Open <a href="${esc(note.verificationUri)}" target="_blank" rel="noopener">${esc(note.verificationUri)}</a></div><strong>${esc(note.userCode)}</strong><div class="auth-note">The server will finish after you approve this device.</div></div>`;
    else if (note?.message) notification = renderInfoNote(note);
    const notices = (flow.notices || []).filter(item => item?.message).map(renderInfoNote).join("");
    let prompt = "";
    if (flow.prompt?.type === "select") prompt = `<select data-auth-input aria-label="${esc(flow.prompt.message)}">${(flow.prompt.options || []).map(option => `<option value="${esc(option.id)}">${esc(option.label)}</option>`).join("")}</select>`;
    else if (flow.prompt) prompt = `<input data-auth-input type="${flow.prompt.type === "secret" ? "password" : "text"}" placeholder="${esc(flow.prompt.placeholder || "")}" aria-label="${esc(flow.prompt.message)}">`;
    return `<div class="auth-flow-card" data-auth-flow-id="${esc(flow.id || "")}" data-auth-prompt-id="${esc(flow.prompt?.id || "")}" role="dialog" aria-label="Provider login">
      <div class="auth-flow-head"><strong>Provider login</strong><button class="ghost-btn" data-auth-cancel aria-label="Cancel login">×</button></div>
      ${notification}${notices}
      ${flow.prompt ? `<div class="auth-prompt"><label>${esc(pastesLocalhostCallback(flow) ? "After you sign in, your browser lands on a localhost page that won't load. Copy that page's full address and paste it here." : flow.prompt.message)}</label>${prompt}<button class="settings-save" data-auth-submit>Submit</button></div>` : ""}
      ${flow.state === "pending" ? `<div class="auth-note">Waiting for provider…</div>` : ""}
      ${flow.error ? `<div class="provider-error">${esc(flow.error.message)}</div>` : ""}
    </div>`;
  }
  notificationsPage() {
    const { status, mode, busy, error, note } = store.state.push;
    const on = status === "on";
    const phone = /iPhone|iPad/.test(navigator.userAgent);
    const sub = {
      unsupported: phone ? "On an iPhone or iPad, add pi-web to your Home Screen from Safari's Share menu, then turn this on from there." : "This browser can't receive notifications.",
      blocked: "Notifications are blocked for pi-web. Allow them in this device's settings, then reopen pi-web.",
    }[status] || "Sent when pi-web isn't on screen here. Each device has its own setting.";
    const modes = [["questions", "Questions"], ["mine", "My messages"], ["all", "Everything"]];
    const detail = { questions: "Only when a session asks you something.", mine: "When a session asks you something, or finishes a turn you started from pi-web.", all: "When any session asks you something or finishes a turn, including on your machines." }[mode];
    const off = busy ? "disabled" : "";
    return `<section class="settings-section">
        <div class="settings-card settings-card-spaced"><div class="settings-row">
          <div class="sr-main"><div class="sr-title">Notify this device</div><div class="sr-sub">${sub}</div></div>
          <button class="settings-switch" role="switch" data-act="toggle-push" aria-checked="${on}" aria-label="Notify this device" ${off || (["on", "off"].includes(status) ? "" : "disabled")}><span aria-hidden="true"></span></button>
        </div>
        ${on ? `<div class="settings-row">
          <div class="sr-main"><div class="sr-title">Notify me about</div><div class="sr-sub">${detail}</div></div>
          <div class="segmented" role="group" aria-label="Notify me about">${modes.map(([value, label]) => `<button data-push-mode="${value}" aria-pressed="${mode === value}" ${off}>${label}</button>`).join("")}</div>
        </div>
        <div class="settings-row">
          <div class="sr-main"><div class="sr-title">Test</div><div class="sr-sub" role="status">${esc(note || "Sends one to this device now.")}</div></div>
          <button class="btn btn-secondary" data-act="test-push" ${off}>Send</button>
        </div>` : ""}</div>
        ${error ? `<div class="provider-error" role="alert">${esc(error)}</div>` : ""}
      </section>`;
  }
  appearancePage() {
    return `<section class="settings-section">
        <div class="settings-card settings-card-spaced"><div class="settings-row">
          <div class="sr-main"><div class="sr-title">Theme</div><div class="sr-sub">Stored in this browser.</div></div>
          <div class="segmented" role="group" aria-label="Theme">${[["system", "System"], ["light", "Light"], ["dark", "Dark"]].map(([value, label]) => `<button data-theme-choice="${value}" aria-pressed="${(document.documentElement.dataset.theme || "system") === value}">${label}</button>`).join("")}</div>
        </div>
        <div class="settings-row">
          <div class="sr-main"><div class="sr-title">Show hidden files</div><div class="sr-sub">Lists files and folders whose names start with a dot (<span class="settings-mono">.github</span>, <span class="settings-mono">.env</span>) in Files. Stored in this browser.</div></div>
          <button class="settings-switch" role="switch" data-act="toggle-hidden-files" aria-checked="${store.state.showHiddenFiles !== false}" aria-label="Show hidden files"><span aria-hidden="true"></span></button>
        </div></div>
      </section>`;
  }
  providersPage() {
    const providers = store.state.providers || [];
    const errorShown = new Set();
    const rows = subscriptions => providers.flatMap(provider => {
      const methods = provider.authMethods?.length ? provider.authMethods : [null];
      return methods.filter(method => !!method?.subscription === subscriptions).map(method => {
        const showError = !errorShown.has(provider.id);
        errorShown.add(provider.id);
        return this.providerRow(provider, method, showError);
      });
    });
    const group = (title, list) => list.length
      ? `<div class="settings-section-title provider-group-title">${title}</div><div class="settings-card settings-card-spaced">${list.join("")}</div>` : "";
    const subscriptions = rows(true);
    const keys = rows(false);
    return `<section class="settings-section">
        <p class="settings-intro">Model providers Pi can use. Signing out removes that login from this server only.</p>
        ${group("Subscriptions", subscriptions)}${group("API keys", keys)}
        ${subscriptions.length || keys.length ? "" : `<div class="modal-empty">No provider status available.</div>`}
      </section>
      ${this.authFlowCard()}`;
  }
  piPage() {
    const piState = store.state.piConfiguration || {};
    const piConfig = piState.config || { profile: null, packages: [], extensions: [] };
    const profileInputValue = piConfig.profile || "";
    const profileStatus = ["loaded", "cached"].includes(piState.profile?.status)
      ? `${piState.profile.status === "cached" ? "Using cached" : "Loaded"} ${piState.profile.source}${piState.profile.ref ? ` @ ${piState.profile.ref}` : ""}${piState.profile.commit ? ` · ${piState.profile.commit.slice(0, 12)}` : ""}`
      : piState.profile?.status === "error"
        ? `Profile error: ${piState.profile.error}`
        : "Using the deployment's Pi settings";
    const loadedExtensions = Array.isArray(piState.runtime?.extensions) ? piState.runtime.extensions : [];
    const loadedSkills = Array.isArray(piState.runtime?.skills) ? piState.runtime.skills : [];
    const skillCount = Array.isArray(piState.runtime?.skills) ? loadedSkills.length : (piState.runtime?.skills || 0);
    const packageStatus = piState.runtime?.packageStatus;
    const packageSummary = packageStatus?.configured
      ? ` · ${packageStatus.loaded} of ${packageStatus.configured} package${packageStatus.configured === 1 ? "" : "s"} active${packageStatus.failed ? `, ${packageStatus.failed} skipped` : ""}`
      : "";
    const runtimeSummary = piState.runtime
      ? `${piState.runtime.prompts || 0} prompts${piState.runtime.loadedAt ? ` · loaded ${new Date(piState.runtime.loadedAt).toLocaleTimeString()}` : ""}${packageSummary}`
      : "Resources load when a session runtime is attached.";
    const piProblems = [
      ...(piState.warnings || []),
      ...(piState.runtime?.errors || []).map(error => `${error.path}: ${error.error}`),
      ...(piState.runtime?.skillDiagnostics || []).map(error => `${error.path || "skill"}: ${error.message}`),
    ];
    const piOperation = operationFeedback("pi-profile", "Applying Pi resources…");
    const s = store.state;
    const clientBuild = globalThis.document?.querySelector('meta[name="pi-build"]')?.content || "";
    const buildLabel = clientBuild && s.buildId && clientBuild !== s.buildId
      ? `${clientBuild} (server ${s.buildId})`
      : (s.buildId || clientBuild || "unknown");
    const link = (id, title, value) => `<button class="settings-row settings-link" data-settings-category="${id}"><div class="sr-main"><div class="sr-title">${title}</div></div><span class="settings-mono">${value}</span><span class="settings-link-chevron" aria-hidden="true">${icon("chevronRight")}</span></button>`;
    return `<section class="settings-section">
        <div class="settings-section-title">Loaded</div>
        <div class="settings-card settings-card-spaced">
          <div class="settings-row"><div class="sr-main"><div class="sr-title">${esc(profileStatus)}</div><div class="sr-sub">${esc(runtimeSummary)}</div></div></div>
          ${piState.runtime ? link("extensions", "Extensions", loadedExtensions.length) + link("skills", "Skills", skillCount) : ""}
          ${piProblems.length ? `<div class="settings-row"><div class="sr-main"><div class="sr-title">Problems</div><div class="provider-error">${piProblems.map(esc).join("<br>")}</div></div></div>` : ""}
        </div>
      </section>
      <section class="settings-section">
        <div class="settings-section-title">Profile</div>
        <div class="settings-card settings-card-spaced">
          <div class="settings-row settings-path-row">
            <div class="sr-main"><div class="sr-title">Dotfiles profile</div><div class="sr-sub">Optional: enter a local path or HTTPS URL. Leave blank to use only the deployment's Pi settings. GitHub profiles read <span class="settings-mono">.pi/agent/settings.json</span> and supported resources.</div></div>
            <input class="settings-inline-input pi-profile-input" data-setting="piProfile" value="${esc(profileInputValue)}" placeholder="https://github.com/owner/dotfiles">
          </div>
          <div class="settings-row settings-path-row">
            <div class="sr-main"><div class="sr-title">Extra packages to load</div><div class="sr-sub">Optional packages added on top of the profile. Enter one Pi npm/git package source per line; missing packages install on Save &amp; reload.</div></div>
            <textarea class="settings-inline-input pi-resource-list" data-setting="piPackages" rows="4" placeholder="npm:context-mode&#10;git:github.com/owner/pi-extension">${esc((piConfig.packages || []).join("\n"))}</textarea>
          </div>
          <details class="settings-advanced" data-settings-details="advanced" ${(piConfig.extensions || []).length ? "open" : ""}><summary>Advanced</summary><div class="settings-row settings-path-row">
            <div class="sr-main"><div class="sr-title">Local extension paths (advanced)</div><div class="sr-sub">Optional server-local extension files or directories, one path per line. These are not package names; relative paths resolve from <span class="settings-mono">PI_WEB_HOME</span>.</div></div>
            <textarea class="settings-inline-input pi-resource-list" data-setting="piExtensions" rows="4" placeholder="/data/extensions/my-extension.ts">${esc((piConfig.extensions || []).join("\n"))}</textarea>
          </div></details>
          <div class="settings-row settings-actions-row"><span class="sr-sub">Fetches the profile, installs missing packages and reloads idle sessions; refused while a session is running. Remote extensions run with the server user's full permissions.</span><div class="settings-actions"><button class="settings-save" data-act="save-pi-configuration" ${this.isBusy("save-pi-configuration") ? `disabled aria-busy="true"` : ""}>${this.isBusy("save-pi-configuration") ? "Saving &amp; reloading…" : "Save &amp; reload"}</button>${piOperation}</div></div>
        </div>
      </section>
      <section class="settings-section">
        <div class="settings-section-title">Server</div>
        <div class="settings-card settings-card-spaced">
          <div class="settings-row"><div class="sr-main"><div class="sr-title">Build</div><div class="sr-sub">Share it with any problem report.</div></div><span class="settings-mono">${esc(buildLabel)}</span></div>
          <div class="settings-row"><div class="sr-main"><div class="sr-title">Server logs</div><div class="sr-sub">Why a hook, push or merge failed.</div></div><button class="settings-action" data-act="open-logs">Open logs</button></div>
        </div>
      </section>`;
  }
  resourcesPage(kind) {
    const items = store.state.piConfiguration?.runtime?.[kind];
    const list = Array.isArray(items) ? items : [];
    const rows = list.map(item => `<div class="settings-row pi-resource-row"><div class="sr-main">
        <div class="sr-title">${esc(item.name || "Unnamed")}</div>
        ${item.description ? `<div class="sr-sub">${esc(item.description)}</div>` : ""}
        <div class="settings-mono pi-resource-path">${esc(item.path || "")}</div>
        ${[item.source, item.scope, item.origin].some(Boolean) ? `<div class="sr-sub">${esc([item.source, item.scope, item.origin].filter(Boolean).join(" · "))}</div>` : ""}
      </div></div>`).join("");
    return `<section class="settings-section"><div class="settings-card settings-card-spaced">${rows || `<div class="settings-row"><div class="sr-sub">No ${kind} loaded.</div></div>`}</div></section>`;
  }
  workersPage() {
    const inventory = store.state.workers;
    const workers = inventory?.workspaces || [];
    const awake = workers.some(worker => worker.state === "running");
    const results = this.workerResults
      ? `<div class="worker-results" role="status">${this.workerResults.map(result => `<div class="${result.ok ? "" : "error"}">${esc(result.name)}: ${result.ok ? "reloaded" : esc(workerErrorMessage({ error: result.error }))}</div>`).join("")}</div>`
      : "";
    const list = inventory
      ? workers.length ? workers.map(worker => workerCard(worker, inventory.usageAvailable, { canDelete: !!worker.repository })).join("") : `<div class="modal-empty">No workers yet. Adding a project starts one.</div>`
      : store.state.workersError ? "" : `<div class="modal-empty">Loading workers…</div>`;
    return `<section class="settings-section">
        <div class="settings-card settings-card-spaced"><div class="settings-row">
          <div class="sr-main"><div class="sr-title">Reload</div><div class="sr-sub">Re-reads the dotfiles profile and extensions in each awake worker. Sleeping workers are not woken.</div></div>
          <button class="settings-save" data-act="reload-all-workers" ${awake && !this.isBusy("reload-all-workers") ? "" : "disabled"} ${this.isBusy("reload-all-workers") ? `aria-busy="true"` : ""}>${this.isBusy("reload-all-workers") ? "Reloading…" : "Reload all awake workers"}</button>
        </div>${results}</div>
        ${store.state.workersError ? `<div class="provider-error">${esc(store.state.workersError)}</div>` : ""}
        ${list}
      </section>`;
  }
  syncPage() {
    const syncState = store.state.sync || {};
    const syncSettings = store.state.settings?.sync || {};
    const syncServerUrl = syncSettings.serverUrl?.value || "";
    const syncServerEditable = syncSettings.serverUrl?.editable !== false;
    const syncLabel = syncState.configured ? "Connected" : "Local only";
    return `<section class="settings-section">
        <div class="settings-card settings-card-spaced">
          ${syncServerEditable ? `<div class="settings-row settings-path-row">
            <div class="sr-main"><div class="sr-title">Remote relay server</div><div class="sr-sub">Connects live machine sessions and pi-sync-host daemons via pi-syncd. Leave empty to disable remote machines.</div></div>
            <input class="settings-inline-input" data-setting="syncServerUrl" value="${esc(syncServerUrl)}" placeholder="https://pi-sync.example">
          </div>` : ""}
          <div class="settings-row"><div class="sr-main"><div class="sr-title">${esc(syncLabel)}</div><div class="sr-sub">${syncState.configured ? esc(syncState.serverUrl || syncServerUrl) : "No remote relay configured."}</div></div><span class="status-dot ${syncState.configured ? "" : "off"}"></span></div>
          ${syncServerEditable ? `<div class="settings-row settings-actions-row"><span></span><button class="settings-save" data-act="save-sync-settings" ${this.isBusy("save-sync-settings") ? `disabled aria-busy="true"` : ""}>${this.isBusy("save-sync-settings") ? "Saving…" : "Save"}</button></div>` : ""}
        </div>
      </section>`;
  }
  repositoriesPage() {
    const settings = store.state.settings || {};
    const source = settings.defaultRepositorySource?.value || store.state.repositorySources?.default || "github";
    const sourceEditable = settings.defaultRepositorySource?.editable !== false;
    const owner = settings.githubOwner?.value || "";
    const ownerEditable = settings.githubOwner?.editable !== false;
    const githubStatus = store.state.repositorySources?.sources?.find(source => source.id === "github");
    const githubSummary = githubStatus?.authenticated
      ? `Connected${githubStatus.account?.login ? ` as ${githubStatus.account.login}` : ""}`
      : githubStatus?.configured ? "Not connected" : "Sign-in requires server GitHub app setup";
    return `<section class="settings-section">
        <div class="settings-card settings-card-spaced">
          <div class="settings-row settings-path-row">
            <div class="sr-main"><div class="sr-title">Default source</div><div class="sr-sub">Choose where the project picker opens first.</div></div>
            <select class="settings-select" data-setting="defaultRepositorySource" ${sourceEditable ? "" : "disabled"}>
              ${["github", "git-url"].map(value => `<option value="${value}" ${source === value ? "selected" : ""}>${value === "github" ? "GitHub" : "Git URL"}</option>`).join("")}
            </select>
          </div>
          <div class="settings-row settings-path-row">
            <div class="sr-main"><div class="sr-title">GitHub owner filter</div><div class="sr-sub">Only repositories owned by this account or organization are shown.</div></div>
            <input class="settings-inline-input" data-setting="githubOwner" value="${esc(owner)}" placeholder="bry-guy" ${ownerEditable ? "" : "disabled"}>
          </div>
          <div class="settings-row"><div class="sr-main"><div class="sr-title">GitHub account</div><div class="sr-sub">${esc(githubSummary)}. Use the project picker to sign in or choose a repository.</div><div class="provider-actions"><button class="settings-action" data-act="open-github-picker">${githubStatus?.authenticated ? "Manage repositories" : "Sign in with GitHub"}</button>${githubStatus?.authenticated && githubStatus.credentialSource === "stored" ? `<button class="settings-action quiet" data-github-logout>Sign out</button>` : ""}</div></div></div>
          <div class="settings-row settings-actions-row"><span class="settings-mono">${sourceEditable && ownerEditable ? "Stored in config.json" : "One or more values are environment-controlled"}</span><div class="settings-actions"><button class="settings-save" data-act="save-repository-settings" ${(sourceEditable || ownerEditable) && !this.isBusy("save-repository-settings") ? "" : "disabled"} ${this.isBusy("save-repository-settings") ? `aria-busy="true"` : ""}>${this.isBusy("save-repository-settings") ? "Saving…" : "Save"}</button></div></div>
        </div>
      </section>`;
  }
  defaultsPage() {
    const thinkingLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
    const defaultThinkingLevel = store.state.defaultThinkingLevel || "";
    return `<section class="settings-section">
      <div class="settings-card settings-card-spaced">
        <div class="settings-row">
          <div class="sr-main"><div class="sr-title">Default model</div><div class="sr-sub">Automatic follows your Pi profile (its default model, then its first enabled model), else the first available model.${store.state.defaultModelStatus === "unavailable" ? " The configured model is currently unavailable." : ""}</div></div>
          <pi-model-picker data-mode="default" data-variant="settings"></pi-model-picker>
        </div>
        <div class="settings-row settings-path-row">
          <div class="sr-main"><div class="sr-title">Default thinking mode</div><div class="sr-sub">Used for new chats; existing sessions keep their saved mode.</div></div>
          <select class="settings-select" data-setting="defaultThinkingLevel">
            <option value="" ${defaultThinkingLevel ? "" : "selected"}>Follow Pi profile</option>
            ${thinkingLevels.map(level => `<option value="${level}" ${level === defaultThinkingLevel ? "selected" : ""}>${level}</option>`).join("")}
          </select>
        </div>
        ${store.state.reposRootSource === "environment" ? "" : `<div class="settings-row settings-path-row">
          <div class="sr-main"><div class="sr-title">Clone folder</div><div class="sr-sub">Where new repositories are cloned. Empty uses <span class="settings-mono">~/src</span>${store.state.reposRootSource === "environment" ? ". <span class=\"settings-mono\">PI_WEB_REPOS_ROOT</span> currently overrides this value" : ""}.</div></div>
          <div class="settings-path-control">
            <input class="repos-root-input" aria-label="Clone folder path" value="${esc(store.state.reposRoot || "")}" placeholder="~/src">
            <button class="settings-save" data-act="save-repos-root" ${this.isBusy("save-repos-root") ? `disabled aria-busy="true"` : ""}>${this.isBusy("save-repos-root") ? "Saving…" : "Save"}</button>
          </div>
        </div>`}
      </div>
      </section>`;
  }
  render() {
    if (store.state.view === "settings" && store.state.settingsCategory === "usage") void this.usage.load();
    else this.usage.stop();
    if (store.state.view === "settings" && store.state.settingsCategory === "diagnostics") this.diagnostics.start();
    else this.diagnostics.stop();
    if (store.state.view !== "settings" && !store.state.settingsCategory) {
      this.syncWorkers();
      return;
    }
    const category = store.state.settingsCategory || DEFAULT_CATEGORY;
    const [parent, subLabel] = SUBPAGES[category] || [];
    const label = subLabel || CATEGORIES.find(([id]) => id === category)[1];
    const navCategory = parent || category;
    const pages = {
      providers: () => this.providersPage(),
      usage: () => this.usage.html(),
      pi: () => this.piPage(),
      workers: () => this.workersPage(),
      sync: () => this.syncPage(),
      repositories: () => this.repositoriesPage(),
      defaults: () => this.defaultsPage(),
      notifications: () => this.notificationsPage(),
      appearance: () => this.appearancePage(),
      diagnostics: () => this.diagnostics.html(),
      extensions: () => this.resourcesPage("extensions"),
      skills: () => this.resourcesPage("skills"),
    };
    const feedback = this.feedback
      ? `<div class="settings-feedback ${this.feedback.kind === "error" ? "error" : ""}" role="status">${esc(this.feedback.message)}</div>`
      : "";
    const preserveInteraction = !this.resettingInteraction;
    this.resettingInteraction = false;
    if (preserveInteraction) this.captureDrafts();
    const active = preserveInteraction ? this.ownerDocument.activeElement : null;
    const focusKey = this.contains(active) ? this.settingKey(active) : null;
    const selection = focusKey && typeof active.selectionStart === "number"
      ? { start: active.selectionStart, end: active.selectionEnd, direction: active.selectionDirection }
      : null;
    if (preserveInteraction) {
      for (const details of this.querySelectorAll("details[data-settings-details]")) {
        this.detailsOpen.set(details.dataset.settingsDetails, details.open);
      }
    }
    const html = `<div class="settings-layout" data-view="${store.state.settingsCategory ? "category" : "list"}">
      <nav class="settings-nav" aria-label="Settings categories">
        <div class="settings-nav-head"><button class="ghost-btn settings-close" data-act="close-settings" title="Back to chat" aria-label="Back to chat">${icon("chevronLeft")}</button><div class="settings-nav-title">Settings</div></div>
        <ul class="settings-nav-list">${CATEGORIES.map(([id, name]) => `<li><button class="settings-nav-item${id === navCategory ? " active" : ""}" data-settings-category="${id}"${id === navCategory ? ` aria-current="page"` : ""}><span class="settings-nav-label">${name}</span><span class="settings-nav-chevron" aria-hidden="true">${icon("chevronRight")}</span></button></li>`).join("")}</ul>
      </nav>
      <div class="settings-pane">
        <div class="settings-pane-head">${parent
          ? `<button class="ghost-btn settings-close settings-sub-back" data-settings-category="${parent}" title="Back" aria-label="Back">${icon("chevronLeft")}</button>`
          : `<button class="ghost-btn settings-close settings-pane-back" data-act="settings-list" title="All settings" aria-label="All settings">${icon("chevronLeft")}</button>`}<div class="screen-title">${label}</div></div>
        ${feedback}
        ${pages[category]()}
      </div>
    </div>`;
    setHTML(this, html);
    for (const [key, value] of this.drafts) {
      const control = this.settingControl(key);
      if (!control || control.disabled) continue;
      if (control.type === "checkbox") control.checked = value;
      else control.value = value;
    }
    for (const details of this.querySelectorAll("details[data-settings-details]")) {
      const key = details.dataset.settingsDetails;
      if (this.detailsOpen.has(key)) details.open = this.detailsOpen.get(key);
    }
    if (focusKey) {
      const control = this.settingControl(focusKey);
      if (control && !control.disabled) {
        if (control !== active) control.focus({ preventScroll: true });
        if (selection && typeof control.setSelectionRange === "function") {
          control.setSelectionRange(selection.start, selection.end, selection.direction);
        }
      }
    }
    this.syncWorkers();
  }
}

customElements.define("pi-settings", PiSettings);
