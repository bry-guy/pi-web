import { api } from "./api.js";
import { authFlowBody } from "./auth-flow-card.js";
import { esc } from "./shell.js";
import { setHTML, store } from "./store.js";

const DEFAULT_PROVIDERS = [
  { id: "google-ai-ultra", name: "Google AI Ultra", configured: false, sourceLabel: null, authMethods: [{ id: "oauth", label: "Google AI Ultra", subscription: true }] },
  { id: "antigravity", name: "Antigravity", configured: false, sourceLabel: null, authMethods: [{ id: "oauth", label: "Antigravity (Google)", subscription: true }] },
  { id: "anthropic", name: "Anthropic", configured: false, sourceLabel: null, authMethods: [{ id: "oauth", label: "Anthropic (Claude Pro/Max)", subscription: true }, { id: "api_key", label: "Anthropic API key", subscription: false }] },
  { id: "openai-codex", name: "ChatGPT Codex", configured: false, sourceLabel: null, authMethods: [{ id: "oauth", label: "ChatGPT Codex", subscription: true }] },
  { id: "openai", name: "OpenAI", configured: false, sourceLabel: null, authMethods: [{ id: "api_key", label: "OpenAI API key", subscription: false }] },
];
const PRIORITY_ORDER = ["google-ai-ultra", "antigravity", "anthropic", "openai-codex", "openai"];
const terminal = flow => ["complete", "error", "cancelled"].includes(flow?.state);

function orderedProviders(list) {
  const rank = id => {
    const idx = PRIORITY_ORDER.indexOf(id);
    return idx >= 0 ? idx : PRIORITY_ORDER.length;
  };
  return [...list].sort((a, b) => rank(a.id) - rank(b.id) || a.name.localeCompare(b.name));
}

function flowSignature(flow) {
  if (!flow) return "";
  return JSON.stringify({
    id: flow.id || null,
    state: flow.state || null,
    providerId: flow.providerId || null,
    authType: flow.authType || null,
    notification: flow.notification || null,
    notices: flow.notices || null,
    prompt: flow.prompt || null,
    error: flow.error || null,
  });
}

class PiMachineProviderLogin extends HTMLElement {
  connectedCallback() {
    this.innerHTML = `<dialog class="machine-provider-login" aria-labelledby="machine-provider-login-title">
      <div class="session-picker-head">
        <div><strong id="machine-provider-login-title"></strong><div class="session-picker-subtitle"></div></div>
        <button type="button" class="ghost-btn" data-login-close aria-label="Close sign-in">×</button>
      </div>
      <div class="session-picker-body" data-login-content></div>
    </dialog>`;
    this.dialog = this.querySelector("dialog");
    this.content = this.querySelector("[data-login-content]");
    this.providers = DEFAULT_PROVIDERS;
    this.lastRenderKey = "";
    this.onClick = event => {
      if (event.target.closest("[data-login-close]")) { this.close(); return; }
      const startBtn = event.target.closest("[data-login-start]");
      if (startBtn) {
        void this.startLogin(startBtn.dataset.providerId || "openai-codex", startBtn.dataset.authType || "oauth");
        return;
      }
      if (event.target.closest("[data-login-back]")) {
        this.stop();
        this.activeProvider = null;
        this.render(true);
        return;
      }
      if (event.target.closest("[data-login-copy]")) { void this.copyCode(); return; }
      if (event.target.closest("[data-auth-submit]")) { void this.submitPrompt(); }
    };
    this.onKeyDown = event => {
      if (event.key === "Enter" && event.target.matches?.("[data-auth-input]")) {
        event.preventDefault();
        void this.submitPrompt();
      }
    };
    this.addEventListener("click", this.onClick);
    this.addEventListener("keydown", this.onKeyDown);
    this.dialog.addEventListener("cancel", event => { event.preventDefault(); this.close(); });
    this.onPageHide = event => { if (!event.persisted) this.stop(); };
    window.addEventListener("pagehide", this.onPageHide);
    this.unsubscribe = store.subscribe(w => { if (w === "state") this.sync(); });
    this.sync();
  }

  disconnectedCallback() {
    this.stop();
    this.unsubscribe?.();
    this.removeEventListener("click", this.onClick);
    this.removeEventListener("keydown", this.onKeyDown);
    window.removeEventListener("pagehide", this.onPageHide);
  }

  close() {
    store.set({ machineProviderLogin: null });
  }

  sync() {
    const selection = store.state.machineProviderLogin;
    if (selection && (store.state.remoteSessionId !== selection.sessionId || store.state.view === "settings"
      || store.remoteSession(selection.sessionId)?.device !== selection.device)) {
      this.close();
      return;
    }
    if (selection === this.selection) return;
    this.stop();
    this.selection = selection;
    this.activeProvider = null;
    this.providers = DEFAULT_PROVIDERS;
    this.lastRenderKey = "";
    if (!selection) {
      if (this.dialog.close) this.dialog.close();
      else this.dialog.removeAttribute("open");
      setHTML(this.content, "");
      return;
    }
    this.dialog.querySelector("strong").textContent = `Sign in on ${selection.device}`;
    this.dialog.querySelector(".session-picker-subtitle").textContent = `This sign-in stays on ${selection.device}. It does not change pi-web or its workers.`;
    this.render(true);
    if (!this.dialog.open) {
      if (this.dialog.showModal) this.dialog.showModal();
      else this.dialog.setAttribute("open", "");
      this.content.querySelector("[data-login-start]")?.focus();
    }
    void this.loadProviders(selection);
    if (selection.providerId) {
      const matched = this.providers.find(p => p.id === selection.providerId);
      const defaultMethod = matched?.authMethods?.[0]?.id || "oauth";
      void this.startLogin(selection.providerId, defaultMethod);
    }
  }

  async loadProviders(selection) {
    try {
      const res = await api.machineLoginProviders(selection.sessionId);
      if (this.selection !== selection) return;
      if (Array.isArray(res?.providers) && res.providers.length) {
        this.providers = orderedProviders(res.providers);
        this.render();
      }
    } catch {
      return;
    }
  }

  stop() {
    clearTimeout(this.timer);
    const flow = this.flow;
    this.request = null;
    this.flow = null;
    this.error = null;
    this.submitting = false;
    if (flow?.id && !terminal(flow)) void api.authCancel(flow.id, true).catch(() => {});
  }

  async copyCode() {
    const status = this.content.querySelector(".machine-provider-code [role='status']");
    const note = this.flow?.notification;
    if (!status || note?.type !== "device_code") return;
    try {
      await navigator.clipboard.writeText(note.userCode);
      status.textContent = "Copied";
    } catch {
      status.textContent = "Select and copy the code manually.";
    }
  }

  async submitPrompt() {
    if (this.submitting || !this.flow?.id || !this.flow?.prompt?.id) return;
    const input = this.content.querySelector("[data-auth-input]");
    if (!input) return;
    const value = String(input.value ?? "").trim();
    if (!value) { input.focus(); return; }
    const request = this.request;
    const flowId = this.flow.id;
    const promptId = this.flow.prompt.id;
    this.submitting = true;
    this.error = null;
    this.render(true);
    try {
      const { flow } = await api.authInput(flowId, promptId, value);
      if (this.request !== request) return;
      this.flow = flow;
      this.submitting = false;
      this.render(true);
      clearTimeout(this.timer);
      if (terminal(flow)) this.request = null;
      else this.timer = setTimeout(() => { void this.poll(request, flowId); }, 400);
    } catch (error) {
      if (this.request !== request) return;
      this.submitting = false;
      this.error = error.message || "Could not submit input.";
      this.render(true);
    }
  }

  async startLogin(providerId, authType = "oauth") {
    if (this.request || !this.selection) return;
    const { sessionId, device, hostId } = this.selection;
    const matched = this.providers.find(p => p.id === providerId);
    const request = this.request = {};
    this.activeProvider = { id: providerId, name: matched?.name || providerId, authType };
    this.flow = { state: "pending", providerId, authType };
    this.error = null;
    this.submitting = false;
    this.render(true);
    this.querySelector("[data-login-close]")?.focus();
    try {
      const payload = { device, hostId, providerId, ...(authType !== "oauth" ? { authType } : {}) };
      const { flow } = await api.machineProviderLogin(sessionId, payload);
      if (this.request !== request) { void api.authCancel(flow.id, true).catch(() => {}); return; }
      this.flow = flow;
      this.render(true);
      void this.poll(request, flow.id);
    } catch (error) {
      if (this.request !== request) return;
      this.request = this.flow = null;
      this.error = error.message || "Could not start sign-in.";
      this.render(true);
    }
  }

  async poll(request, id) {
    try {
      const { flow } = await api.authFlow(id);
      if (this.request !== request) return;
      this.flow = flow;
      if (terminal(flow)) {
        this.request = null;
        this.submitting = false;
      } else {
        this.timer = setTimeout(() => { void this.poll(request, id); }, 1000);
      }
    } catch {
      if (this.request !== request) return;
      this.stop();
      this.error = "Lost track of the sign-in. Try again.";
    }
    this.render();
  }

  render(force = false) {
    if (!this.selection) return;
    const key = JSON.stringify({
      active: this.activeProvider,
      flow: flowSignature(this.flow),
      error: this.error,
      pending: !!this.request,
      submitting: !!this.submitting,
      providers: this.providers,
    });
    if (!force && key === this.lastRenderKey) return;
    this.lastRenderKey = key;
    const { device } = this.selection;
    if (this.activeProvider) {
      const flow = this.flow;
      const pending = !!this.request;
      const complete = flow?.state === "complete";
      const { id: providerId, name, authType } = this.activeProvider;
      const action = pending
        ? `<button type="button" class="btn btn-secondary" data-login-close>Cancel sign-in</button>`
        : complete
          ? `<button type="button" class="btn btn-primary" data-login-close>Done</button>`
          : `<button type="button" class="btn btn-secondary" data-login-back>Other providers</button><button type="button" class="btn btn-primary" data-login-start data-provider-id="${esc(providerId)}" data-auth-type="${esc(authType)}" aria-label="Sign in to ${esc(name)}">Try again</button>`;
      setHTML(this.content, `<div class="machine-provider-row">
        <div><strong>${esc(name)}</strong><div class="session-picker-subtitle">${authType === "api_key" ? "API key" : "OAuth sign-in"}</div></div>
        ${pending ? "" : `<div class="machine-provider-actions">${action}</div>`}
      </div>
      ${flow ? `<div class="auth-flow-card" aria-live="polite">${authFlowBody(flow, { device })}${complete ? `<div class="auth-note">Signed in on ${esc(device)}. Open the model picker to see available models.</div>` : ""}</div>` : ""}
      ${this.error ? `<div class="provider-error" role="alert">${esc(this.error)}</div>` : ""}
      ${pending ? `<div class="machine-provider-actions"><button type="button" class="btn btn-secondary" data-login-back>Back</button>${action}</div>` : ""}`);
      if (this.submitting) {
        const submitBtn = this.content.querySelector("[data-auth-submit]");
        if (submitBtn) submitBtn.disabled = true;
      }
      return;
    }
    const rows = this.providers.map(provider => {
      const methods = provider.authMethods || [{ id: "oauth", label: "Sign in" }];
      const subtitle = provider.installed === false
        ? "agy CLI not installed on this device"
        : provider.configured
          ? `Signed in${provider.sourceLabel ? ` · ${provider.sourceLabel}` : ""}`
          : methods.map(m => m.label).join(" · ");
      const buttons = provider.installed === false
        ? ""
        : methods.map((method, idx) => `<button type="button" class="btn ${idx === 0 ? "btn-primary" : "btn-secondary"}" data-login-start data-provider-id="${esc(provider.id)}" data-auth-type="${esc(method.id)}" aria-label="Sign in to ${esc(provider.name)}${methods.length > 1 ? ` (${esc(method.label)})` : ""}">${methods.length > 1 ? (method.id === "api_key" ? "API key" : "Sign in") : (provider.configured ? "Re-authenticate" : "Sign in")}</button>`).join("");
      return `<div class="machine-provider-row">
        <div><strong>${esc(provider.name)}</strong><div class="session-picker-subtitle">${esc(subtitle)}</div></div>
        <div class="machine-provider-actions">${buttons}</div>
      </div>`;
    }).join("");
    setHTML(this.content, `${rows}${this.error ? `<div class="provider-error" role="alert">${esc(this.error)}</div>` : ""}`);
  }
}

customElements.define("pi-machine-provider-login", PiMachineProviderLogin);
