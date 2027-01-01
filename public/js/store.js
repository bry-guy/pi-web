// One flat state object + subscribers, mirroring the design handoff's State
// section. Transcripts are cached per session and fed by SSE.
export const CONTRACT_VERSION = 1;

function* iterateSessions(nodes = []) {
  for (const node of nodes) {
    yield node;
    yield* iterateSessions(node.children || []);
  }
}

function timeValue(value) {
  const timestamp = Date.parse(String(value || ""));
  return Number.isFinite(timestamp) ? timestamp : 0;
}

function compareActivity(a, b, field = "updatedAt") {
  return (timeValue(b[field] || b.activityAt) - timeValue(a[field] || a.activityAt))
    || String(a.id || "").localeCompare(String(b.id || ""));
}

function sortSessionNodes(nodes, topLevel = true) {
  for (const node of nodes || []) sortSessionNodes(node.children || [], false);
  return (nodes || []).sort((a, b) => compareActivity(a, b, topLevel ? "activityAt" : "updatedAt"));
}

export const SHOW_HIDDEN_FILES_KEY = "pi-show-hidden-files";
// A per-browser view preference, like the theme; hidden files are shown unless turned off.
function showHiddenFilesFromStorage() {
  try { return globalThis.localStorage?.getItem(SHOW_HIDDEN_FILES_KEY) !== "false"; } catch { return true; }
}

const OPEN_TREE_STORAGE_KEY = "pi-web:open-tree";
function openTreeFromStorage() {
  try {
    const value = JSON.parse(globalThis.localStorage?.getItem(OPEN_TREE_STORAGE_KEY) || "{}");
    return value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).filter(([, open]) => typeof open === "boolean"))
      : {};
  } catch {
    return {};
  }
}
function persistOpenTree(openTree) {
  try { globalThis.localStorage?.setItem(OPEN_TREE_STORAGE_KEY, JSON.stringify(openTree)); } catch {}
}

const WORK_LENS_STORAGE_KEY = "pi-web:work-lens";
const SIDE_ROOM_STORAGE_KEY = "pi-web:side-room";
const SIDE_COLLAPSED_STORAGE_KEY = "pi-web:side-collapsed";
const VALID_SIDE_ROOMS = new Set(["inbox", "machines", "projects", "primes", "workers", "chats"]);
function sideCollapsedFromStorage() {
  try { return globalThis.localStorage?.getItem(SIDE_COLLAPSED_STORAGE_KEY) === "true"; } catch { return false; }
}
function workLensFromStorage() {
  try { return globalThis.localStorage?.getItem(WORK_LENS_STORAGE_KEY) === "machines" ? "machines" : "projects"; } catch { return "projects"; }
}
function sideRoomFromStorage() {
  try {
    const saved = globalThis.localStorage?.getItem(SIDE_ROOM_STORAGE_KEY);
    if (saved && VALID_SIDE_ROOMS.has(saved)) return saved;
  } catch { /* storage is optional */ }
  return workLensFromStorage();
}

const DISMISSED_STORAGE_KEY = "pi-web:inbox-dismissed";
function dismissedFromStorage() {
  try {
    const value = JSON.parse(globalThis.localStorage?.getItem(DISMISSED_STORAGE_KEY) || "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}

export const UNREAD_STORAGE_KEY = "pi-web:unread";
const RUNNING_STORAGE_KEY = "pi-web:running";
export function idsFromStorage(key) {
  try {
    const value = JSON.parse(globalThis.localStorage?.getItem(key) || "{}");
    return value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).filter(([, on]) => on === true))
      : {};
  } catch { return {}; }
}
/** Sets or clears one id in the stored set and returns it. Read first: another tab may have changed it. */
function storeId(key, current, id, on) {
  const ids = globalThis.localStorage ? { ...idsFromStorage(key) } : { ...current };
  if (on) ids[id] = true; else delete ids[id];
  try { globalThis.localStorage?.setItem(key, JSON.stringify(ids)); } catch { return on ? { ...current, [id]: true } : Object.fromEntries(Object.entries(current).filter(([k]) => k !== id)); }
  return ids;
}

function findSessionPath(nodes, id, path = []) {
  for (const node of nodes || []) {
    const next = [...path, node];
    if (node.id === id) return next;
    const hit = findSessionPath(node.children, id, next);
    if (hit) return hit;
  }
  return null;
}

// Skip DOM writes when markup is unchanged: rewriting identical HTML still
// costs layout and replaces nodes mid-tap, which drops the tap's click.
// Callers pass the same esc()/renderMarkdown()-built markup they previously
// assigned directly; this helper adds no new untrusted input path.
export function setHTML(el, html) {
  if (el.__html === html) return false;
  el.innerHTML = html;
  el.__html = html;
  return true;
}

export const store = {
  inboxItems: [], // what the sidebar last listed under Inbox; derived from state by workModel
  state: {
    view: "chat",            // chat | settings | inbox | mem
    inboxItem: null,         // id of the Inbox item shown in the main pane
    todos: [],               // conversations flagged by hand: { id, kind, title, device, project, at }
    primeAsks: [],           // pending live asks from prime-runner
    dismissed: dismissedFromStorage(), // Inbox id -> what it was waiting on when marked read here
    memAvailable: false,
    projectId: null,
    sessionId: null,
    chatId: null,            // non-null => plain chat (no project workspace controls)
    machineProviderLogin: null,
    remoteSessionId: null,   // non-null => live remote-controlled session on another device
    remoteSessionMeta: null, // last-seen { device, cwdShort, title } so offline banner stays readable
    railOpen: true,
    drawerOpen: false,
    openTree: openTreeFromStorage(),
    sideCollapsed: sideCollapsedFromStorage(), // the sidebar shows the sessions of one category at a time
    sideCategory: null, // the one tapped open; null = the one with the current session
    openTools: {},
    primePanelAgent: null,
    openActivity: {},
    openDirs: {},
    confirm: null,          // merge | push | deleteBranch confirmation payload
    operation: null,         // most recent operation status
    operations: [],           // recent client-visible operations for Logs
    logsOpen: false,
    logs: [],
    logsFile: "logs/pi-web.log",
    logsLoading: false,
    logsError: null,
    filesOpen: false,
    showHiddenFiles: showHiddenFilesFromStorage(), // file tree shows names starting with "."
    repoPickerOpen: false,
    repoPickerSource: null,
    projectMenu: null,         // { projectId } while the Project menu is open
    sessionPicker: null,       // { projectId, mode: "new"|"switch"|"fork", sourceSessionId, branch, name }
    sessionPickerError: null,
    query: "",
    repoQuery: "",
    drafts: {},              // sessionId -> unsent composer text
    model: null,             // active session model reference
    requestedModel: null,    // unavailable historical model when using a fallback
    modelFallback: false,
    modelUnavailable: false,
    defaultModel: null,      // configured setting; null means Automatic
    defaultThinkingLevel: "medium",
    effectiveDefaultModel: null,
    defaultModelStatus: "automatic",
    modelError: null,
    models: [],              // registry-backed { id, provider, label }
    error: null,             // transient composer/action error
    commandNotice: null,     // last web-adapted Pi slash-command result
    toasts: [],              // short results of async actions, newest last
    asks: {},                  // sessionId -> the question Pi is waiting on there
    extensionStatuses: {},
    fatalError: null,        // unrecoverable wire-contract error
    fileError: null,
    filePath: null,
    fileView: null,
    fileTarget: "origin",
    fileTargets: ["origin", "primary"],
    fileLoading: false,
    filesLoading: false,
    filesLoadedKey: null,
    // server data
    projects: [],
    piProjects: [],
    piProjectsEnabled: false,
    chats: [],
    remoteSessions: [],
    remoteMachines: [],
    archivedSession: null,   // { device, sessionId, title, cwd, cwdShort, project, model }
    roles: [],               // granted roles: { id, project, role, workspace, state, … }
    newPanel: null,          // { project, target } while New is open
    browsePanel: null,
    sideTab: "work",         // the sidebar side shown: "work" | "chats"
    sideRoom: sideRoomFromStorage(), // inbox | machines | projects | primes | workers | chats
    workLens: workLensFromStorage(), // how "work" is grouped: "projects" | "machines"
    rolePanel: null,         // id of the role whose panel is open
    machinePanel: null,      // { device, tab?: "history"|"spawn" }
    graduateChat: null,      // { id, title }
    push: { status: "loading", mode: "mine", busy: false, error: null, note: null }, // notifications on this device
    primes: [],              // prime-runner primes: { name, agent, project, description, model, schedule, timeZone, memory, workflows, running, pendingApprovals }
    primeRuns: [],
    buildId: null,
    startedAt: null,
    reconnecting: false,
    offline: globalThis.navigator?.onLine === false,
    updateAvailable: false,
    providers: [],
    piConfiguration: null,
    repositorySources: null,
    sync: null,
    uiConfig: null,
    settings: null,
    settingsCategory: null,  // Settings page; null = category list (mobile) or the default page (desktop)
    workers: null,           // workspaced inventory for the Settings → Workers page
    workersError: null,
    reposRoot: null,     // folder new repositories are cloned into
    reposRootSource: "default", // default | config | environment
    files: [],
    queued: {},              // sessionId -> { steering: [text], followUp: [text] } (queue_update)
    unread: idsFromStorage(UNREAD_STORAGE_KEY), // sessionId -> completed reply not yet read
    running: idsFromStorage(RUNNING_STORAGE_KEY), // sessionId -> seen working; kept so a turn that ends while the page is away is noticed
    transcripts: {},         // sessionId -> { records, streaming, seq }
  },
  listeners: new Set(),
  set(patch) {
    Object.assign(this.state, typeof patch === "function" ? patch(this.state) : patch);
    this.notify("state");
  },
  setSideRoom(room) {
    const next = VALID_SIDE_ROOMS.has(room) ? room : "projects";
    try { globalThis.localStorage?.setItem(SIDE_ROOM_STORAGE_KEY, next); } catch { /* storage is optional */ }
    const patch = { sideRoom: next, sideTab: next === "chats" ? "chats" : "work", sideCategory: null };
    if (next === "machines" || next === "projects") {
      try { globalThis.localStorage?.setItem(WORK_LENS_STORAGE_KEY, next); } catch { /* storage is optional */ }
      patch.workLens = next;
    }
    this.set(patch);
  },
  setWorkLens(lens) {
    this.setSideRoom(lens === "machines" ? "machines" : "projects");
  },
  setSideCollapsed(collapsed) {
    try { globalThis.localStorage?.setItem(SIDE_COLLAPSED_STORAGE_KEY, String(collapsed)); } catch { /* storage is optional */ }
    this.set({ sideCollapsed: collapsed, sideCategory: null });
  },
  setOpenTree(key, open) {
    this.state.openTree[key] = !!open;
    persistOpenTree(this.state.openTree);
    this.notify("state");
  },
  isReading(id) {
    return !!id && this.state.view === "chat" && this.activeKey() === id && !this.state.drawerOpen && globalThis.document?.visibilityState !== "hidden";
  },
  markRead(id) {
    if (!id || !this.state.unread[id]) return;
    this.state.unread = storeId(UNREAD_STORAGE_KEY, this.state.unread, id, false);
    this.notify("state");
  },
  markUnread(id, { missed = false } = {}) {
    if (!id || (!missed && this.isReading(id)) || this.state.unread[id]) return;
    this.state.unread = storeId(UNREAD_STORAGE_KEY, this.state.unread, id, true);
    this.notify("state");
  },
  setDismissed(id, signature) {
    const next = { ...this.state.dismissed };
    if (signature) next[id] = signature; else delete next[id];
    try { globalThis.localStorage?.setItem(DISMISSED_STORAGE_KEY, JSON.stringify(next)); } catch { /* storage is optional */ }
    this.set({ dismissed: next });
  },
  /** A session that stopped waiting may later ask the same thing again; that must show. */
  forgetAnswered() {
    for (const r of this.state.remoteSessions || []) {
      if (this.state.dismissed[r.id] && !r.waiting && !r.waitingDialog && !this.state.primeAsks.some(ask => ask.target?.session_id === r.id)) this.setDismissed(r.id, null);
    }
  },
  setRunning(id, on) {
    if (!!this.state.running[id] !== on) this.state.running = storeId(RUNNING_STORAGE_KEY, this.state.running, id, on);
  },
  /**
   * After the server lists its sessions: one that was working and no longer is has finished without its turn_end arriving,
   * so its reply was not seen. For the session on screen that waits for a full `refresh`: its turn_end may be just behind.
   */
  noteFinished({ refresh = false } = {}) {
    const ids = [...this.state.chats, ...(this.state.remoteSessions || [])].map(item => item.id);
    const add = nodes => { for (const node of nodes || []) { ids.push(node.id); add(node.children); } };
    for (const project of this.state.projects) add(project.sessions);
    for (const id of ids) {
      const streaming = !!this.transcript(id).streaming;
      if (this.state.running[id] && !streaming) {
        if (!refresh && this.isReading(id)) continue;
        this.markUnread(id, { missed: true });
      }
      this.setRunning(id, streaming);
    }
  },
  notify(what) {
    for (const fn of this.listeners) fn(what);
  },
  setError(message, ms = 5000) {
    const token = Symbol("error");
    this._errorToken = token;
    this.set({ error: message });
    if (ms > 0) setTimeout(() => {
      if (this._errorToken === token) this.set({ error: null });
    }, ms);
  },
  touchSession(id, at = Date.now()) {
    const stamp = new Date(at).toISOString();
    for (const project of this.state.projects) {
      const path = findSessionPath(project.sessions, id);
      if (!path) continue;
      const target = path.at(-1);
      target.updatedAt = stamp;
      target.when = "now";
      for (const node of path) node.activityAt = stamp;
      sortSessionNodes(project.sessions);
      this.notify("state");
      return;
    }
    const chat = this.state.chats.find(item => item.id === id);
    if (chat) {
      chat.updatedAt = stamp;
      chat.activityAt = stamp;
      chat.when = "now";
      this.state.chats.sort((a, b) => compareActivity(a, b));
      this.notify("state");
    }
  },
  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  },
  activeKey() {
    return this.state.archivedSession?.sessionId || this.state.remoteSessionId || this.state.chatId || this.state.sessionId;
  },
  remoteSession(id = this.state.remoteSessionId) {
    if (!id) return null;
    return (this.state.remoteSessions || []).find(item => item.id === id) || null;
  },
  machine(device) {
    if (!device) return null;
    return (this.state.remoteMachines || []).find(item => item.device === device) || null;
  },
  draft(id = this.activeKey()) {
    if (!id) return "";
    const draft = this.state.drafts[id];
    return typeof draft === "string" ? draft : draft?.text || "";
  },
  draftData(id = this.activeKey()) {
    if (!id) return null;
    const draft = this.state.drafts[id];
    if (typeof draft === "string") return this.state.drafts[id] = { text: draft, attachments: [] };
    return draft || null;
  },
  ensureDraft(id) {
    return this.draftData(id) || (id ? (this.state.drafts[id] = { text: "", attachments: [] }) : null);
  },
  draftAttachments(id = this.activeKey()) {
    const attachments = this.draftData(id)?.attachments;
    return Array.isArray(attachments) ? attachments : [];
  },
  setDraft(value, id = this.activeKey()) {
    if (!id) return;
    const draft = this.ensureDraft(id);
    const text = value || "";
    if (text !== draft.text) draft.revision = (draft.revision || 0) + 1;
    draft.text = text;
    this.trimDraft(id);
    this.notify("draft");
  },
  setDraftAttachments(attachments, id = this.activeKey()) {
    if (!id) return;
    const draft = this.ensureDraft(id);
    const next = attachments || [];
    if (next !== draft.attachments) draft.revision = (draft.revision || 0) + 1;
    draft.attachments = next;
    this.trimDraft(id);
    this.notify("draft");
  },
  setDraftPendingAttachments(count, id = this.activeKey()) {
    if (!id) return;
    const draft = this.ensureDraft(id);
    if (count) draft.pendingAttachments = count;
    else delete draft.pendingAttachments;
    this.trimDraft(id);
    this.notify("draft");
  },
  setDraftSending(sending, id = this.activeKey()) {
    if (!id) return;
    const draft = this.ensureDraft(id);
    if (sending) draft.sending = true;
    else delete draft.sending;
    this.trimDraft(id);
    this.notify("draft");
  },
  hasDraft(id = this.activeKey()) {
    const draft = this.draftData(id);
    return !!(this.draft(id) || draft?.attachments?.length || draft?.pendingAttachments || draft?.sending);
  },
  trimDraft(id) {
    const draft = this.state.drafts[id];
    if (draft && !this.draft(id) && !draft.attachments?.length && !draft.pendingAttachments && !draft.sending) delete this.state.drafts[id];
  },
  clearDraft(id = this.activeKey()) {
    if (!id) return;
    delete this.state.drafts[id];
    this.notify("draft");
  },
  transcript(id = this.activeKey()) {
    return this.state.transcripts[id] || { records: [], streaming: false };
  },
  project() {
    return this.state.projects.find(p => p.id === this.state.projectId) || null;
  },
  findSession(id, nodes) {
    nodes = nodes || (this.project()?.sessions ?? []);
    for (const n of nodes) {
      if (n.id === id) return n;
      const r = this.findSession(id, n.children);
      if (r) return r;
    }
    return null;
  },
  findAnySession(id) {
    for (const project of this.state.projects) {
      const node = this.findSession(id, project.sessions);
      if (node) return node;
    }
    return this.state.chats.find(chat => chat.id === id)
      || (this.state.remoteSessions || []).find(item => item.id === id)
      || null;
  },
  sessionsUsingWorkspace(workspacePath) {
    const sessions = [];
    for (const project of this.state.projects) {
      for (const node of iterateSessions(project.sessions)) {
        if (node.workspacePath === workspacePath) sessions.push(node);
      }
    }
    return sessions;
  },
  inProject() {
    return this.state.view === "chat" && !this.state.chatId && !this.state.remoteSessionId && !!this.state.sessionId;
  },
};

// Callbacks for toast buttons, kept out of the store so state stays plain data.
export const toastActions = new Map();

// Short, non-blocking result of an async action; dismisses itself. An optional
// `action` ({ label, run }) adds a button and keeps the toast up a little longer.
export function toast(message, tone = "info", action = null) {
  const id = Math.random().toString(36).slice(2);
  if (action) toastActions.set(id, action.run);
  store.set({ toasts: [...store.state.toasts, { id, message, tone, actionLabel: action?.label || null }].slice(-3) });
  setTimeout(() => {
    toastActions.delete(id);
    store.set({ toasts: store.state.toasts.filter(item => item.id !== id) });
  }, action ? 8000 : 3500);
}
