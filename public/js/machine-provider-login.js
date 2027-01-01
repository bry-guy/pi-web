import { api } from "./api.js";
import { authFlowBody } from "./auth-flow-card.js";
import { esc } from "./shell.js";
import { setHTML, store } from "./store.js";

const CODEX = "openai-codex";
const terminal = flow => ["complete", "error", "cancelled"].includes(flow?.state);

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
    this.onClick = event => {
      if (event.target.closest("[data-login-close]")) this.close();
      if (event.target.closest("[data-login-start]")) void this.startLogin();
      if (event.target.closest("[data-login-copy]")) void this.copyCode();
    };
    this.addEventListener("click", this.onClick);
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
    if (!selection) {
      if (this.dialog.close) this.dialog.close();
      else this.dialog.removeAttribute("open");
      setHTML(this.content, "");
      return;
    }
    this.dialog.querySelector("strong").textContent = `Sign in on ${selection.device}`;
    this.dialog.querySelector(".session-picker-subtitle").textContent = `This sign-in stays on ${selection.device}. It does not change pi-web or its workers.`;
    this.render();
    if (!this.dialog.open) {
      if (this.dialog.showModal) this.dialog.showModal();
      else this.dialog.setAttribute("open", "");
      this.content.querySelector("[data-login-start]")?.focus();
    }
  }

  stop() {
    clearTimeout(this.timer);
    const flow = this.flow;
    this.request = null;
    this.flow = null;
    this.error = null;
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

  async startLogin() {
    if (this.request || !this.selection) return;
    const { sessionId, device, hostId } = this.selection;
    const request = this.request = {};
    this.flow = { state: "pending" };
    this.error = null;
    this.render();
    this.querySelector("[data-login-close]").focus();
    try {
      const { flow } = await api.machineProviderLogin(sessionId, { device, hostId, providerId: CODEX });
      if (this.request !== request) { void api.authCancel(flow.id, true).catch(() => {}); return; }
      this.flow = flow;
      void this.poll(request, flow.id);
    } catch (error) {
      if (this.request !== request) return;
      this.request = this.flow = null;
      this.error = error.message || "Could not start sign-in.";
      this.render();
    }
  }

  async poll(request, id) {
    try {
      const { flow } = await api.authFlow(id);
      if (this.request !== request) return;
      this.flow = flow;
      if (terminal(flow)) this.request = null;
      else this.timer = setTimeout(() => { void this.poll(request, id); }, 1000);
    } catch {
      if (this.request !== request) return;
      this.stop();
      this.error = "Lost track of the sign-in. Try again.";
    }
    this.render();
  }

  render() {
    if (!this.selection) return;
    const { device } = this.selection;
    const flow = this.flow;
    const pending = !!this.request;
    const complete = flow?.state === "complete";
    const action = pending
      ? `<button type="button" class="btn btn-secondary" data-login-close>Cancel sign-in</button>`
      : complete ? `<button type="button" class="btn btn-primary" data-login-close>Done</button>`
      : `<button type="button" class="btn btn-primary" data-login-start aria-label="Sign in to ChatGPT Codex">${flow || this.error ? "Try again" : "Sign in"}</button>`;
    setHTML(this.content, `<div class="machine-provider-row">
      <div><strong>ChatGPT Codex</strong><div class="session-picker-subtitle">ChatGPT subscription · device code</div></div>
      ${pending ? "" : action}
    </div>
    ${flow ? `<div class="auth-flow-card" aria-live="polite">${authFlowBody(flow, { device })}${complete ? `<div class="auth-note">Signed in on ${esc(device)}. Open the model picker to see available models.</div>` : ""}</div>` : ""}
    ${this.error ? `<div class="provider-error" role="alert">${esc(this.error)}</div>` : ""}
    ${pending ? `<div class="machine-provider-actions">${action}</div>` : ""}`);
  }
}

customElements.define("pi-machine-provider-login", PiMachineProviderLogin);
