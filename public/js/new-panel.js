// The one place to start anything: a chat, a session on a machine, or a role's run.
import { api, refreshState } from "./api.js";
import { esc, icon, newChat, newPiProject, openSpawnedRemoteSession, selectSession } from "./shell.js";
import { NO_PROJECT, targetsFor } from "./sidebar-model.js";
import { setHTML, store, toast } from "./store.js";

const RECENT_KEY = "pi-web:new-recent";
const SHOWN_PROJECTS = 4;
const LIVE_WAIT_MS = 90_000;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

/** project → { target, at }: where each project was last started. */
function recent() {
  try { return JSON.parse(globalThis.localStorage?.getItem(RECENT_KEY) || "{}") || {}; } catch { return {}; }
}
function remember(project, target) {
  try { globalThis.localStorage?.setItem(RECENT_KEY, JSON.stringify({ ...recent(), [project]: { target, at: Date.now() } })); } catch { /* storage is optional */ }
}

function projectNames() {
  const s = store.state;
  const names = new Set();
  for (const m of s.remoteMachines || []) if (m.capabilities?.spawn) for (const p of m.projects || []) names.add(p.name);
  for (const r of s.roles || []) names.add(r.project);
  const used = recent();
  return [...names].sort((a, b) => (used[b]?.at || 0) - (used[a]?.at || 0) || a.localeCompare(b));
}

const spawnMachines = () => (store.state.remoteMachines || []).filter(m => m.capabilities?.spawn);

/** Without machines or roles there is nothing to choose, so New makes a chat straight away. */
export const hasChoices = () => projectNames().length > 0 || spawnMachines().length > 0;

function currentProject() {
  const s = store.state;
  if (s.sideTab === "chats" || s.chatId) return null;
  const remote = store.remoteSession() || s.remoteSessionMeta;
  if (s.remoteSessionId) return remote?.project || null;
  const workspace = s.projects.find(p => p.id === s.projectId)?.workspace;
  return (s.roles || []).find(r => r.workspace && r.workspace === workspace)?.project || null;
}

function currentTarget(project) {
  if (project) return null;
  const s = store.state;
  if (!s.remoteSessionId) return null;
  const remote = store.remoteSession() || s.remoteSessionMeta;
  if (remote?.device && spawnMachines().some(m => m.device === remote.device)) return `machine:${remote.device}`;
  return null;
}

export function openNew({ project = currentProject(), target = null } = {}) {
  const normalized = project === NO_PROJECT ? null : (projectNames().includes(project) ? project : null);
  const resolvedTarget = target ?? currentTarget(normalized);
  store.set({ newPanel: { project: normalized, target: resolvedTarget }, drawerOpen: false });
}

// A spawned session takes a few seconds to come online; what the user typed must survive that failing.
async function sendWhenLive(id, text, device) {
  const deadline = Date.now() + LIVE_WAIT_MS;
  try {
    while (!store.remoteSession(id)) {
      if (Date.now() > deadline) throw new Error(`it did not come online on ${device}`);
      await pause(500);
    }
    await api.message(id, text);
  } catch (err) {
    if (!store.draftData(id)?.text) store.setDraft(text, id);
    store.setError(`Your message was not sent: ${err.message || err}. It is kept in the session's message box.`);
  }
}

class PiNewPanel extends HTMLElement {
  connectedCallback() {
    this.shown = null;
    this.reset();
    this.unsub = store.subscribe(w => { if (w === "state") this.render(); });
    this.addEventListener("click", e => this.onClick(e));
    this.addEventListener("submit", e => { e.preventDefault(); void this.start(); });
    this.addEventListener("keydown", e => {
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void this.start(); }
    });
    this.render();
  }
  disconnectedCallback() { this.unsub?.(); }

  reset() {
    this.busy = null;
    this.error = null;
    this.allProjects = false;
    this.models = { target: null, list: [] };
  }

  target() {
    const panel = store.state.newPanel;
    const targets = targetsFor(store.state, panel?.project).filter(t => !t.disabled);
    const wanted = panel?.target || recent()[panel?.project || "__none__"]?.target;
    return targets.find(t => t.id === wanted) || targets[0] || null;
  }

  onClick(e) {
    if (e.target === this.querySelector(".session-picker-scrim")) { store.set({ newPanel: null }); return; }
    const t = e.target.closest("[data-act]");
    if (!t) return;
    const act = t.dataset.act;
    if (act === "close") { store.set({ newPanel: null }); return; }
    if (this.busy) return;
    this.error = null;
    if (act === "about") store.set({ newPanel: { project: t.dataset.project || null, target: null } });
    else if (act === "target") store.set({ newPanel: { ...store.state.newPanel, target: t.dataset.target } });
    else if (act === "more") { this.allProjects = true; this.render(); }
    else if (act === "role-details") store.set({ newPanel: null, rolePanel: t.dataset.id });
    else if (act === "add-project") {
      store.set({ newPanel: null });
      if (store.state.piProjectsEnabled) void newPiProject();
      else store.set({ repoPickerOpen: true, drawerOpen: false });
    }
    else if (act === "connect-machine") store.set({ newPanel: null, view: "settings", settingsCategory: "sync", drawerOpen: false });
  }

  async loadModels(target) {
    this.models = { target: target.id, list: [] };
    const { models } = await api.roleModels(target.role.project, target.role.role).catch(() => ({ models: [] }));
    if (this.models.target !== target.id) return;
    this.models.list = models;
    this.render();
  }

  async start() {
    const panel = store.state.newPanel;
    if (!panel || this.busy) return;
    const { project } = panel;
    const target = this.target();
    const text = this.querySelector("[name='task']").value.trim();
    const model = this.querySelector("[name='model']")?.value || null;
    if (!target) return;
    if (target.kind === "role" && !text) { this.error = "Say what this role should do."; this.render(); return; }
    // Closing the panel doesn't stop a start already under way, but it must not pull the user somewhere later.
    const stillHere = () => store.state.newPanel === panel;
    const say = message => { if (stillHere()) { this.busy = message; this.render(); } };
    say("Starting…");
    remember(project || "__none__", target.id);
    try {
      if (target.kind === "chat") {
        const id = await newChat();
        store.set({ newPanel: null });
        if (id && text) await api.message(id, text).catch(err => {
          store.setDraft(text, id);
          store.setError(`Your message was not sent: ${err.message || err}`);
        });
      } else if (target.kind === "machine") {
        const isProject = !!project;
        const res = await api.spawnOnMachine(target.device, isProject ? { project } : {});
        if (!res?.sessionId) throw new Error(`${target.device} did not start a session.`);
        if (text) void sendWhenLive(res.sessionId, text, target.device);
        if (!stillHere()) { toast(isProject ? `Started a session in ${project} on ${target.device}` : `Started a session on ${target.device}`); return; }
        store.set({ newPanel: null });
        openSpawnedRemoteSession({ sessionId: res.sessionId, device: target.device, cwd: res.cwd || "", project: isProject ? project : null, title: text.split("\n")[0].slice(0, 80) || (isProject ? project : "New session") });
      } else {
        const { role } = target;
        let { run } = await api.startRoleRun({ project, role: role.role, task: text, model });
        while (run.state === "starting") {
          say(run.message || "Starting…");
          await pause(1000);
          ({ run } = await api.roleRun(run.id));
        }
        if (run.state === "error") throw new Error(run.message);
        await refreshState();
        if (!stillHere()) { toast(`${target.label} is running`); return; }
        store.set({ newPanel: null });
        selectSession(run.projectId, run.sessionId);
      }
    } catch (err) {
      const message = err.message || err.error || "Could not start.";
      if (stillHere()) this.error = message;
      else store.setError(`${target?.label || "New chat"} did not start: ${message}`);
    } finally {
      if (stillHere()) { this.busy = null; this.render(); }
    }
  }

  render() {
    const panel = store.state.newPanel;
    if (!panel) {
      if (this.shown) { this.shown = false; this.reset(); this.innerHTML = ""; }
      return;
    }
    if (!this.shown) {
      this.shown = true;
      this.innerHTML = `<div class="session-picker-scrim"><section class="session-picker machine-modal new-panel" role="dialog" aria-modal="true" aria-label="New">
        <div class="session-picker-head"><div class="panel-head-title"><div class="modal-title">New</div></div><button type="button" class="ghost-btn" data-act="close" aria-label="Close" title="Close">${icon("close")}</button></div>
        <form class="session-picker-body panel-form"><label class="field"><span class="sr-only">Message</span><textarea name="task" placeholder="What do you want to do?"></textarea></label><div data-about></div><div data-targets></div><div data-model></div><div data-actions></div></form></section></div>`;
      this.querySelector("textarea").focus();
    }
    const { project } = panel;
    const names = projectNames();
    const shown = this.allProjects ? names : names.slice(0, SHOWN_PROJECTS);
    if (project && !shown.includes(project)) shown.push(project);
    const off = this.busy ? "disabled" : "";
    const chip = (value, label, on) => `<button type="button" class="choice-chip" data-act="about" data-project="${esc(value)}" aria-pressed="${on}" ${off}>${esc(label)}</button>`;
    setHTML(this.querySelector("[data-about]"), names.length
      ? `<div class="choice-label">Project</div><div class="choice-chips">${chip("", "None", !project)}${shown.map(name => chip(name, name, name === project)).join("")}${shown.length < names.length ? `<button type="button" class="choice-chip" data-act="more">More…</button>` : ""}</div>`
      : "");

    const targets = targetsFor(store.state, project);
    const target = this.target();
    const emptyTargets = `Nothing online can run ${esc(project)} right now.`;
    setHTML(this.querySelector("[data-targets]"), `<div class="choice-label">Where</div>${targets.map(t => `<div class="choice-row">
      <button type="button" class="choice-option" data-act="target" data-target="${esc(t.id)}" aria-pressed="${t.id === target?.id}" ${t.disabled ? "disabled" : off}><i class="choice-radio" aria-hidden="true"></i><span><strong>${esc(t.label)}</strong><small>${esc(t.detail)}</small></span></button>
      ${t.kind === "role" ? `<button type="button" class="choice-details" data-act="role-details" data-id="${esc(t.role.id)}" aria-label="What ${esc(t.label)} can reach">Details</button>` : ""}</div>`).join("")
      || `<div class="panel-empty">${emptyTargets}</div>`}`);

    if (target?.kind === "role" && this.models.target !== target.id) void this.loadModels(target);
    const models = target?.kind === "role" ? this.models.list : [];
    setHTML(this.querySelector("[data-model]"), !models.length ? "" : `<label class="field"><span>Model</span><select name="model"><option value="">Role default</option>${models.map(m => `<option value="${esc(m.id)}">${esc(m.label || m.id)}</option>`).join("")}</select></label>`);
    setHTML(this.querySelector("[data-actions]"), `${this.error ? `<div class="panel-error" role="alert">${esc(this.error)}</div>` : ""}<div class="panel-actions">${this.busy ? `<span class="panel-hint" role="status">${esc(this.busy)}</span>` : ""}<button type="submit" class="btn btn-primary" ${this.busy || !target ? "disabled" : ""}>Start</button></div><div class="new-panel-foot"><button type="button" class="link-btn" data-act="add-project">Add project…</button><button type="button" class="link-btn" data-act="connect-machine">Connect machine…</button></div>`);
    this.querySelector("[name='task']").disabled = !!this.busy;
  }
}

customElements.define("pi-new-panel", PiNewPanel);
