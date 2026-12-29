import { api, openTranscript, primeTranscriptLoading, refreshState, transcriptLoading } from "./api.js";
import { activeOperations, beginOperation, completeOperation, operationForScope, operationHint } from "./operations.js";
import { setHTML, store, toast } from "./store.js";
import { hasChoices, openNew } from "./new-panel.js";
import { openBrowse } from "./browse-panel.js";
import { CLUSTER, chatGroups, colorsFor, itemState, MACHINE_COLORS, machineColors, primeProjectOf, primeSessionsOf, PROJECT_COLORS, roleName, rollupState, runTitle, workModel } from "./sidebar-model.js";
import { launchSetup } from "./panel-utils.js";
import { openChatsMenu, openProjectMenu } from "./project-menu.js";
import { inboxPreview, isTodo, markInboxRead, openInboxItem, setTodo } from "./inbox.js";

export const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
export const mobile = () => matchMedia("(max-width: 760px)").matches;
// workspaced reports running | sleeping | starting; the UI says awake | asleep | starting.
export const workerStateLabel = state => ({ running: "awake", sleeping: "asleep", starting: "starting" })[state] || state || "awake";
const ACTIVE_SESSION_STORAGE_KEY = "pi-web:active-session";
function saveActiveSession(value) {
  try { globalThis.localStorage?.setItem(ACTIVE_SESSION_STORAGE_KEY, JSON.stringify(value)); } catch { /* storage is optional */ }
}
// The open conversation is in the URL (?s=<id>), so Back and Forward move between sessions.
export const urlSessionId = () => new URL(location.href).searchParams.get("s");
// "push" adds a Back step when switching from another conversation; "replace" (startup, server-driven moves) does not; "none" (popstate) leaves the URL.
// On a phone a switch never adds one: the sidebar is how to move between conversations there, and the system's edge
// swipe is Back, so with steps to go back to, opening the sidebar would jump to another conversation instead.
function showInUrl(id, mode = "push") {
  if (mode === "none") return;
  const url = new URL(location.href);
  const current = url.searchParams.get("s");
  if (current === id) return;
  url.searchParams.set("s", id);
  if (current && mode === "push") {
    url.hash = ""; // a file, steps or settings view belongs to the conversation being left
    if (mobile()) history.replaceState({ piSession: id }, "", url);
    else history.pushState({ piSession: id }, "", url);
  } else history.replaceState(history.state, "", url);
}
/** Names the open conversation in the URL again, after a Back step that did not move to another one. */
export function restoreUrl() {
  const id = store.activeKey();
  if (id) showInUrl(id, "replace");
}
function savedActiveSession() {
  try {
    const value = JSON.parse(globalThis.localStorage?.getItem(ACTIVE_SESSION_STORAGE_KEY) || "null");
    return value && typeof value === "object" ? value : null;
  } catch { return null; }
}
export const icon = name => {
  const paths = {
    settings: '<g transform="scale(.8333)" stroke-width="2"><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/></g>',
    chevronLeft: '<path d="m12.5 4-6 6 6 6"/>',
    copy: '<rect x="7" y="7" width="10" height="10" rx="2"/><path d="M13 7V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h2"/>',
    // Three stacked sheets: the copy glyph with one more sheet behind it, for "copy the whole turn".
    copyTurn: '<rect x="8" y="8" width="9" height="9" rx="1.5"/><path d="M14.25 8V6.75a1.5 1.5 0 0 0-1.5-1.5h-6a1.5 1.5 0 0 0-1.5 1.5v6a1.5 1.5 0 0 0 1.5 1.5H8"/><path d="M11.5 5.25V4A1.5 1.5 0 0 0 10 2.5H4A1.5 1.5 0 0 0 2.5 4v6A1.5 1.5 0 0 0 4 11.5h1.25"/>',
    check: '<path d="m4.5 10.5 3.5 3.5 7.5-8"/>',
    // Distinct glyphs: the sidebar is a panel, the files column is a code symbol (</>).
    sidebar: '<rect x="3" y="4" width="14" height="12" rx="2.5"/><path d="M8 4v12"/>',
    code: '<path d="m6.5 6-4 4 4 4"/><path d="m13.5 6 4 4-4 4"/><path d="m11.4 4-2.8 12"/>',
    chevronRight: '<path d="m7.5 4 6 6-6 6"/>',
    chevronDown: '<path d="m4 7.5 6 6 6-6"/>',
    plus: '<path d="M10 4v12M4 10h12"/>',
    mic: '<rect x="7.5" y="2.5" width="5" height="9.5" rx="2.5"/><path d="M4.5 9.5a5.5 5.5 0 0 0 11 0M10 15v2.5"/>',
    search: '<circle cx="9" cy="9" r="5.5"/><path d="m13 13 4 4"/>',
    close: '<path d="m5 5 10 10M15 5 5 15"/>',
    more: '<circle cx="4.5" cy="10" r="1.4" fill="currentColor" stroke="none"/><circle cx="10" cy="10" r="1.4" fill="currentColor" stroke="none"/><circle cx="15.5" cy="10" r="1.4" fill="currentColor" stroke="none"/>',
    refresh: '<path d="M16.5 10a6.5 6.5 0 1 1-1.9-4.6L16.5 7"/><path d="M16.5 3.5V7H13"/>',
    file: '<path d="M5.5 3.5h5.8L15 7.2v9.3a1.5 1.5 0 0 1-1.5 1.5h-8A1.5 1.5 0 0 1 4 16.5v-11.5A1.5 1.5 0 0 1 5.5 3.5Z"/><path d="M11 3.5v4h4"/>',
    history: '<path d="M10 6v4.2l2.8 1.8"/><path d="M4.2 10a5.8 5.8 0 1 0 1.3-3.7"/><path d="M3.5 3.8v2.8h2.8"/>',
    download: '<path d="M10 3.5v9"/><path d="m6.5 9.5 3.5 3.5 3.5-3.5"/><path d="M4 15.5h12"/>',
    externalLink: '<path d="M11.5 4H16v4.5"/><path d="M16 4 9.5 10.5"/><path d="M14 11.5V15a1.5 1.5 0 0 1-1.5 1.5H5A1.5 1.5 0 0 1 3.5 15V7.5A1.5 1.5 0 0 1 5 6h3.5"/>',
    inbox: '<path d="M3 11.5 5 4h10l2 7.5V16a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-4.5Z"/><path d="M3 11.5h4l1.5 2h3l1.5-2h4"/>',
    memory: '<path d="M4 5.5A1.5 1.5 0 0 1 5.5 4H16v12H5.5A1.5 1.5 0 0 0 4 17.5v-12Z"/><path d="M4 17.5A1.5 1.5 0 0 0 5.5 19H16v-3"/>',
    machines: '<rect x="3" y="4" width="14" height="9.5" rx="1.5"/><path d="M1.5 16h17"/>',
    projects: '<path d="M3 5.5A1.5 1.5 0 0 1 4.5 4H8l1.6 2h5.9A1.5 1.5 0 0 1 17 7.5v7A1.5 1.5 0 0 1 15.5 16h-11A1.5 1.5 0 0 1 3 14.5v-9Z"/>',
    primes: '<path d="M10 2.5 16.5 10 10 17.5 3.5 10 10 2.5Z"/>',
    workers: '<rect x="4" y="6" width="12" height="9" rx="2"/><path d="M10 3v3M7.5 10.5h.01M12.5 10.5h.01M8 13h4"/>',
    chats: '<path d="M4 5.5A1.5 1.5 0 0 1 5.5 4h9A1.5 1.5 0 0 1 16 5.5v6A1.5 1.5 0 0 1 14.5 13H8l-3.5 3v-3H4.5A1.5 1.5 0 0 1 3 11.5v-6Z"/>',
  };
  return `<svg class="icon" viewBox="0 0 20 20" aria-hidden="true" focusable="false">${paths[name] || ""}</svg>`;
};

export function openSessionPicker(projectId, { mode = "switch", sourceSessionId = null, branch = null, name = null } = {}) {
  const project = store.state.projects.find(p => p.id === projectId);
  if (!project) return;
  const source = sourceSessionId || (mode !== "new" ? store.state.sessionId : null);
  const active = source ? store.findSession(source, project.sessions) : null;
  const defaultBranch = project.defaultBranch || project.primaryBranch || "main";
  const unavailable = active && project.contexts?.some(context => context.id === active.contextId && context.kind === "unavailable");
  const currentBranch = unavailable ? null : active ? (active.branch || defaultBranch) : (project.branch || defaultBranch);
  store.set({
    sessionPicker: {
      projectId,
      mode: ["switch", "fork"].includes(mode) ? mode : "new",
      sourceSessionId: source,
      branch: branch || (mode === "new" ? defaultBranch : currentBranch),
      baseBranch: defaultBranch,
      name: name ?? (mode === "new" ? "" : active?.name || active?.title || ""),
      newBranch: "",
      newBranchAuto: false,
      branchMenuOpen: false,
      currentBranch,
    },
    sessionPickerError: null,
    drawerOpen: false,
  });
}

// Start a sleeping worker as soon as the user shows interest, so its ~3s
// startup overlaps with reading and typing instead of the first request.
/**
 * Sidebar entries: a pi project's repositories (projects sharing a `group`) show as one entry named after it,
 * listing all their sessions; each session node keeps its own project id in `pid`.
 */
/** A machine's dot: its own colour everywhere, hollow while offline. */
export function machineDot(device) {
  if (device === CLUSTER) return `<span class="machine-dot cluster" aria-hidden="true"></span>`;
  return `<span class="machine-dot ${machineColorClass(device)}" aria-hidden="true"></span>`;
}
const colorClass = (index, size) => `kc-${index % size} ${index >= size ? "split" : ""}`;
function machineColorClass(device) {
  const m = store.machine(device);
  const hasLive = (store.state.remoteSessions || []).some(r => r.device === device);
  const online = (!!m && m.online !== false) || hasLive;
  return `${colorClass(machineColors(store.state).get(device) ?? 0, MACHINE_COLORS)} ${online ? "online" : "offline"}`;
}
/** What a category's heading opens: the same as its chip in the other view. */
function openCategory({ project, device }) {
  if (project !== undefined) openBrowse({ project });
  else if (device && device !== CLUSTER) store.set({ machinePanel: { device, tab: "history", project: "" }, drawerOpen: false });
  else store.set({ view: "settings", settingsCategory: "workers", drawerOpen: false });
}

/** The coloured bar of a row, and the same mark in the key below the list. Unnamed when text beside it already says it. */
const colorBar = (cls, name = "") => `<span class="key-bar ${cls}" ${name ? `role="img" aria-label="${esc(name)}"` : `aria-hidden="true"`}></span>`;
const machineBar = (device, name = device) => colorBar(device === CLUSTER ? "cluster" : machineColorClass(device), name);

export function sidebarProjects(projects = store.state.projects) {
  const out = [];
  const groups = new Map();
  for (const p of projects) {
    if (!p.group) { out.push(p); continue; }
    let g = groups.get(p.group);
    if (!g) {
      g = { id: groupId(p.group), name: p.group, group: p.group, members: [], sessions: [], workspace: p.workspace, workspaceState: p.workspaceState };
      groups.set(p.group, g);
      out.push(g);
    }
    g.members.push(p);
    for (const n of p.sessions || []) g.sessions.push({ ...n, pid: p.id });
  }
  // A pi project without repositories yet still gets an entry (its menu adds the first one).
  for (const pp of store.state.piProjects || []) {
    if (groups.has(pp.name)) continue;
    const g = { id: groupId(pp.name), name: pp.name, group: pp.name, members: [], sessions: [], workspace: pp.workspace, workspaceState: pp.workspaceState, synced: pp.synced || null };
    groups.set(pp.name, g);
    out.push(g);
  }
  for (const g of groups.values()) g.sessions.sort((a, b) => String(b.activityAt || "").localeCompare(String(a.activityAt || "")));
  return out;
}

export const groupId = name => `group:${name}`;
const sessionCount = n => `${n} session${n === 1 ? "" : "s"}`;

/** The repositories (projects) of the pi project `id` names, or the one project it is. */
export function groupMembers(id) {
  const entry = sidebarProjects().find(p => p.id === id);
  return entry?.members || (entry ? [entry] : []);
}

/** The sidebar entry for `id` (a project or a pi project). */
export function sidebarEntry(id) {
  return sidebarProjects().find(p => p.id === id) || null;
}

/** New pi project: a name; its repositories are added from its menu. */
export async function newPiProject() {
  const name = (prompt("New project name (lowercase letters, digits, - . _)") || "").trim();
  if (!name) return;
  try {
    await api.newProject({ project: name });
    await refreshState();
    store.state.openTree[groupId(name)] = true;
    openProjectMenu(groupId(name));
  } catch (err) {
    store.setError(`Could not create project ${name}: ${err.error || err.message || err}`);
  }
}

function primeProjectNames(primes = store.state.primes) {
  const names = new Set();
  for (const p of primes || []) {
    if (p.project) names.add(p.project);
    if (p.name) names.add(p.name);
    if (p.agent) names.add(p.agent);
  }
  return names;
}

export function activePrimeForSession(sessionId, project = null) {
  const primes = store.state.primes || [];
  if (!primes.length || !project) return null;
  for (const prime of primes) {
    const name = prime.project || prime.name || prime.agent;
    if (name && (project.group === name || project.id === `pp-${name}` || project.name === name || project.workspace === name)) {
      const node = sessionId ? findNode(project.sessions, sessionId) : null;
      const kind = node?.agentKind === "conversation" ? "conversation" : node?.agentKind === "run" ? "run" : "session";
      return { prime: { ...prime, agent: prime.agent || prime.name || name }, kind };
    }
  }
  return null;
}

const primeOpensInFlight = new Set();
/** Opens a prime's single persistent `conversation` session, creating it if it doesn't exist yet. */
export async function openPrimeConversation(agent) {
  if (!agent || primeOpensInFlight.has(agent)) return;
  const { conversation } = primeSessionsOf(store.state, agent);
  if (conversation) {
    selectSession(conversation.pid, conversation.id, { showOperation: true });
    return;
  }
  const proj = primeProjectOf(store.state, agent);
  if (!proj) {
    store.set({ primePanelAgent: agent, drawerOpen: false });
    return;
  }
  primeOpensInFlight.add(agent);
  try {
    const res = await api.newProjectSession(proj.id, { agent, kind: "conversation", name: agent });
    await refreshState().catch(() => {});
    if (res?.id) selectSession(res.projectId || proj.id, res.id, { showOperation: true });
    else store.set({ primePanelAgent: agent, drawerOpen: false });
  } catch (err) {
    store.setError(`Could not open ${agent}: ${err.message || err}`);
  } finally {
    primeOpensInFlight.delete(agent);
  }
}

export const roleStateLabel = role => ({ none: "Not started yet", sleeping: "Asleep", starting: "Starting", running: "Awake", conflict: "Unavailable" })[role.state] || role.state;

export const runWhen = iso => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
};

function wakeEarly(project) {
  if (project?.workspace && project.workspaceState === "sleeping") void api.wakeWorkspace(project.workspace);
}

export function selectSession(projectId, sessionId, { showOperation = false, history: urlMode, skipTranscript = false, read = true } = {}) {
  const project = store.state.projects.find(p => p.id === projectId);
  const node = findNode(project?.sessions, sessionId);
  wakeEarly(project);
  // Before the view changes, so a closing settings view goes back over its own entry, not this one.
  showInUrl(sessionId, urlMode);
  const needsOperation = showOperation && !skipTranscript && !transcriptLoading(sessionId);
  if (!skipTranscript) primeTranscriptLoading(sessionId);
  store.set({
    view: "chat", sideTab: "work", projectId, sessionId, chatId: null, remoteSessionId: null, remoteSessionMeta: null, archivedSession: null, drawerOpen: false, sessionPicker: null, sessionPickerError: null,
    filesOpen: store.state.filesOpen, files: [], fileError: null, filePath: null, fileView: null,
    fileTarget: "origin", fileTargets: ["origin", "primary"], fileLoading: false, filesLoading: false, filesLoadedKey: null,
    model: node?.model || store.state.effectiveDefaultModel || null,
    requestedModel: node?.requestedModel || null,
    modelFallback: !!node?.modelFallback,
    modelUnavailable: !!node?.modelUnavailable,
  });
  saveActiveSession({ kind: "session", projectId, id: sessionId });
  if (read) store.markRead(sessionId);
  if (skipTranscript) return;
  const operation = needsOperation
    ? beginOperation("open-session", "Open session", "", "Request started.", sessionId, {
      projectId, contextId: node?.contextId, workspacePath: node?.workspacePath, action: "open-session",
    })
    : null;
  openTranscript(sessionId, { operation });
}
export function selectSessionById(sessionId, options = {}) {
  const primeNames = primeProjectNames();
  for (const project of store.state.projects) {
    if (findNode(project.sessions, sessionId)) {
      const isPrimeProject = primeNames.has(project.group || project.name);
      if (options.expandTree !== false && !isPrimeProject) store.state.openTree[project.id] = true;
      selectSession(project.id, sessionId, options);
      return true;
    }
  }
  const chat = store.state.chats.find(item => item.id === sessionId);
  if (chat) {
    selectChat(sessionId, options);
    return true;
  }
  const remote = (store.state.remoteSessions || []).find(item => item.id === sessionId);
  if (remote) {
    selectRemoteSession(sessionId, options);
    return true;
  }
  return false;
}

export function selectRemoteSession(remoteId, { history: urlMode, skipTranscript = false, read = true } = {}) {
  const remote = (store.state.remoteSessions || []).find(item => item.id === remoteId);
  showInUrl(remoteId, urlMode);
  if (!skipTranscript) primeTranscriptLoading(remoteId);
  store.set({
    view: "chat", sideTab: "work", remoteSessionId: remoteId, remoteSessionMeta: remote || store.state.remoteSessionMeta || null,
    archivedSession: null,
    chatId: null, sessionId: null, projectId: null, drawerOpen: false, sessionPicker: null, sessionPickerError: null,
    filesOpen: false, files: [], fileError: null, filePath: null, fileView: null,
    fileTarget: "origin", fileTargets: ["origin", "primary"], fileLoading: false, filesLoading: false, filesLoadedKey: null,
    model: remote?.model || store.state.effectiveDefaultModel || null,
    requestedModel: null,
    modelFallback: false,
    modelUnavailable: false,
  });
  saveActiveSession({ kind: "remote", id: remoteId });
  if (read) store.markRead(remoteId);
  if (!skipTranscript) openTranscript(remoteId);
}

// Opens a freshly spawned or resumed remote session immediately while waiting for it to register live via SSE.
export function openSpawnedRemoteSession({ sessionId, device, cwd = "", cwdShort = "", project = null, title = "New session", model = null } = {}) {
  if (!sessionId) return;
  showInUrl(sessionId);
  store.set({
    remoteSessionId: sessionId,
    remoteSessionMeta: {
      id: sessionId,
      sessionId,
      device,
      cwd,
      cwdShort,
      project,
      title,
      model,
      online: true,
    },
    archivedSession: null,
    chatId: null,
    sessionId: null,
    projectId: null,
    drawerOpen: false,
    sessionPicker: null,
    sessionPickerError: null,
    filesOpen: false,
    files: [],
    fileError: null,
    filePath: null,
    fileView: null,
    view: "chat",
    sideTab: "work",
    ...(model ? { model } : {}),
  });
  saveActiveSession({ kind: "remote", id: sessionId });
  store.markRead(sessionId);
}

export async function selectArchivedSession(device, item) {
  const sessionId = item?.sessionId;
  if (!device || !sessionId) return;
  const archived = {
    device,
    sessionId,
    title: item.title || "Archived session",
    cwd: item.cwd || "",
    cwdShort: item.cwdShort || "",
    project: item.project || null,
    model: item.model || null,
  };
  store.state.transcripts[sessionId] = { records: [], streaming: false, seq: -1, archived: true };
  store.set({
    view: "chat",
    archivedSession: archived,
    remoteSessionId: null,
    remoteSessionMeta: null,
    chatId: null,
    sessionId: null,
    projectId: null,
    drawerOpen: false,
    sessionPicker: null,
    sessionPickerError: null,
    filesOpen: false,
    model: item.model || store.state.effectiveDefaultModel || null,
    requestedModel: null,
    modelFallback: false,
    modelUnavailable: false,
  });
  try {
    const res = await api.machineHistoryTranscript(device, sessionId);
    if (store.state.archivedSession?.sessionId !== sessionId) return;
    store.state.transcripts[sessionId] = {
      records: Array.isArray(res.records) ? res.records : [],
      streaming: false,
      seq: res.seq ?? -1,
      archived: true,
    };
    store.notify("transcript");
  } catch (err) {
    store.setError(`Could not load archived transcript: ${err.message || err.error || err}`);
  }
}

export function selectChat(chatId, { history: urlMode, skipTranscript = false, read = true } = {}) {
  const chat = store.state.chats.find(c => c.id === chatId);
  showInUrl(chatId, urlMode);
  if (!skipTranscript) primeTranscriptLoading(chatId);
  store.set({
    view: "chat", sideTab: "chats", chatId, remoteSessionId: null, remoteSessionMeta: null, archivedSession: null, sessionId: null, projectId: null, drawerOpen: false, sessionPicker: null, sessionPickerError: null,
    filesOpen: false, files: [], fileError: null, filePath: null, fileView: null,
    fileTarget: "origin", fileTargets: ["origin", "primary"], fileLoading: false, filesLoading: false, filesLoadedKey: null,
    model: chat?.model || store.state.effectiveDefaultModel || null,
    requestedModel: chat?.requestedModel || null,
    modelFallback: !!chat?.modelFallback,
    modelUnavailable: !!chat?.modelUnavailable,
  });
  saveActiveSession({ kind: "chat", id: chatId });
  if (read) store.markRead(chatId);
  if (!skipTranscript) openTranscript(chatId);
}

// On reload, open the saved conversation before /api/state returns so its
// transcript loads in parallel. main.js validates it once state arrives.
export function openSavedSelectionEarly() {
  const saved = savedActiveSession();
  if (!saved?.id || !["chat", "session"].includes(saved.kind)) return null;
  if (urlSessionId() && urlSessionId() !== saved.id) return null; // the URL names another conversation; main.js opens it

  const isChat = saved.kind === "chat";
  primeTranscriptLoading(saved.id);
  store.set({ view: "chat", chatId: isChat ? saved.id : null, sessionId: isChat ? null : saved.id, projectId: isChat ? null : saved.projectId || null, model: null, requestedModel: null, modelFallback: false, modelUnavailable: false });
  openTranscript(saved.id);
  return saved.id;
}

export function restoreLastSelection(options = {}) {
  const saved = savedActiveSession();
  if (!saved?.id) return false;
  if (saved.kind === "remote" && (store.state.remoteSessions || []).some(item => item.id === saved.id)) {
    selectRemoteSession(saved.id, options);
    return true;
  }
  if (saved.kind === "chat" && store.state.chats.some(chat => chat.id === saved.id)) {
    selectChat(saved.id, options);
    return true;
  }
  if (saved.kind === "session") {
    const project = store.state.projects.find(candidate => candidate.id === saved.projectId && findNode(candidate.sessions, saved.id));
    if (project) {
      store.state.openTree[project.id] = true;
      selectSession(project.id, saved.id, options);
      return true;
    }
  }
  return false;
}
let creatingChat = false;
export async function newChat() {
  if (creatingChat) return;
  creatingChat = true;
  store.notify("state");
  try {
    const { id } = await api.newChat();
    // Select immediately: real `/api/state` discovery can be slow, and waiting
    // here leaves the previous chat active long enough for a prompt to land in
    // the wrong transcript.
    selectChat(id);
    await refreshState();
    return id;
  } finally {
    creatingChat = false;
    store.notify("state");
  }
}

// A new project session opens at once on the main checkout; the server updates main in the background.
const creatingSession = new Set();
// A session with nothing sent yet. The server marks it `draft`; a backend that predates
// that flag (preview runs this UI against production) still titles it "New session" with no name.
export function isDraft(node) {
  if (typeof node.draft === "boolean") return node.draft;
  return !node.name && node.title === "New session" && !node.streaming;
}

// A session with nothing sent yet appears with its first prompt; a prime's run session is
// reached from its conversation's report (or a direct link), never from the lists.
export const unlisted = node => isDraft(node) || node.agentKind === "run";

export async function newProjectSession(projectId) {
  const project = store.state.projects.find(p => p.id === projectId);
  if (!project || creatingSession.has(projectId)) return;
  creatingSession.add(projectId);
  store.notify("state");
  wakeEarly(project);
  const branch = project.defaultBranch || project.primaryBranch || "main";
  const operation = beginOperation("create-session", "New session", "", "Request started.", null, { projectId, action: "create-session" });
  try {
    let result;
    // A sleeping worker answers "starting" until it is up (about a minute at most).
    for (let attempt = 0; ; attempt++) {
      try { result = await api.newProjectSession(projectId, { branch, pull: "background", operationId: operation.id }); break; }
      catch (error) {
        if (error?.error !== "workspace_starting" || attempt >= 20) throw error;
        await new Promise(resolve => setTimeout(resolve, 3000));
      }
    }
    operation.sessionId = result.id;
    completeOperation(operation, result);
    if (result.notice) toast(result.notice, "info");
    if (!findNode(project.sessions, result.id)) {
      const now = new Date().toISOString();
      project.sessions.unshift({ id: result.id, title: "New session", draft: true, contextId: result.contextId || null, branch: "branch" in result ? result.branch : branch, workspacePath: result.workspacePath || null, model: store.state.effectiveDefaultModel, when: "now", updatedAt: now, activityAt: now, streaming: false, children: [] });
    }
    store.state.openTree[projectId] = true;
    selectSession(projectId, result.id);
    launchSetup(result.id, result);
    void refreshState().catch(() => {});
  } catch (error) {
    completeOperation(operation, {}, error);
    store.setError(`Could not start a session: ${error.detail || error.message || error.error || error}`);
  } finally {
    creatingSession.delete(projectId);
    store.notify("state");
  }
}

// Per conversation: one slow close (e.g. waking a worker) must not swallow clicks on other rows.
const closesInFlight = new Set();
const closeErrorMessage = error => ({
  session_streaming: "Stop the current response before closing this conversation.",
  session_queued: "This conversation has queued messages. Send or clear them before closing it.",
  workspace_starting: "This project's worker is starting. Try again in a few seconds.",
}[error?.error] || error?.detail || error?.message || error?.error || "Could not close this conversation.");

function removeNode(nodes, id) {
  const index = (nodes || []).findIndex(node => node.id === id);
  if (index >= 0) return !!nodes.splice(index, 1);
  return (nodes || []).some(node => removeNode(node.children, id));
}

// Closes a session or chat: stops its turn and takes it off the sidebar. The conversation itself is not changed.
export async function closeConversation(id, kind = "session") {
  if (!id || closesInFlight.has(id)) return;
  closesInFlight.add(id);
  store.notify("state");
  const label = kind === "chat" ? "Close chat" : "Close session";
  const title = (kind === "chat" ? store.state.chats.find(chat => chat.id === id) : store.state.projects.map(p => findNode(p.sessions, id)).find(Boolean))?.title || (kind === "chat" ? "Chat" : "Session");
  const operation = beginOperation("close", label, "", "Request started.", id, { action: "close" });
  let result = null;
  try {
    result = await api.close(id, operation.id, kind);
    completeOperation(operation, result);
    // Drop the row now; a slow /api/state must not show it again until the next refresh agrees.
    const s = store.state;
    if (s.projects.some(project => removeNode(project.sessions, id)) || s.chats.some((chat, i) => chat.id === id && s.chats.splice(i, 1))) store.notify("state");
    toast(`Closed “${title}”.`, "info", { label: "Undo", run: () => restoreConversation(id) });
    // Its worktree is now unused, clean and merged: offer the usual Delete branch confirmation.
    const cleanup = result?.cleanup;
    if (cleanup) toast(`${cleanup.branch} is merged and no session uses it.`, "info", { label: "Delete branch…", run: () => store.set({ confirm: { type: "deleteBranch", projectId: cleanup.projectId, id: null, branch: cleanup.branch, primaryBranch: cleanup.primaryBranch, label: cleanup.branch, sessions: [], closeSessions: false, force: false, dirty: false, status: "clean", error: null } }) });
    void refreshState().catch(err => store.setError(`Could not refresh state after close: ${err.message || err}`));
  } catch (error) {
    const displayError = Object.assign(new Error(closeErrorMessage(error)), error);
    completeOperation(operation, result || {}, displayError);
    store.setError(displayError.message);
  } finally {
    closesInFlight.delete(id);
    store.notify("state");
  }
}

// Opens a closed conversation again. A copy an earlier build detached is shared again first; the answer says when it could not be.
export async function restoreConversation(id) {
  try {
    const result = await api.restore(id);
    if (result.syncError) store.setError(result.syncError);
    await refreshState();
    return result;
  } catch (error) {
    store.setError(`Could not open: ${error.detail || error.message || error.error || error}`);
    return null;
  }
}

function findNode(nodes, id) {
  for (const n of nodes || []) {
    if (n.id === id) return n;
    const hit = findNode(n.children, id);
    if (hit) return hit;
  }
  return null;
}
function fuzzyMatch(value, query) {
  if (!query) return true;
  let i = 0;
  const text = String(value || "").toLowerCase();
  for (const char of query.toLowerCase()) {
    i = text.indexOf(char, i);
    if (i < 0) return false;
    i++;
  }
  return true;
}
function nodeMatches(n, q) {
  if (!q) return true;
  return fuzzyMatch(n.title, q) || (n.children || []).some(child => nodeMatches(child, q));
}

/* ---------------- sidebar ---------------- */
const PULSE_MS = 2200;
const streamingSince = new Map();
function hashOffset(id) {
  let h = 0;
  const s = String(id || "");
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return Math.abs(h) % PULSE_MS;
}
/** Stable negative animation-delay seeded from turn start so concurrent working dots pulse out of phase without jumping across renders. */
export function streamingPhaseStyle(id, active, updatedAt) {
  if (!active) {
    streamingSince.delete(id);
    return "";
  }
  let started = streamingSince.get(id);
  if (started === undefined) {
    const parsed = Date.parse(String(updatedAt || ""));
    started = Number.isFinite(parsed) ? parsed : (Date.now() + hashOffset(id));
    streamingSince.set(id, started);
  }
  const delayMs = ((started % PULSE_MS) + PULSE_MS) % PULSE_MS;
  return ` style="animation-delay:-${delayMs}ms"`;
}

class PiSidebar extends HTMLElement {
  connectedCallback() {
    this.unsub = store.subscribe(w => { if (w === "state" || w === "transcript") this.render(); });
    this.addEventListener("click", e => this.onClick(e));
    this.addEventListener("keydown", e => this.onKeyDown(e));
    this.addEventListener("input", e => {
      if (e.target.matches(".rail-search")) {
        store.state.query = e.target.value;
        this.renderResults();
      }
    });
    this.addEventListener("keydown", e => {
      if (e.key === "Escape" && e.target.matches(".rail-search") && e.target.value) { e.preventDefault(); this.clearSearch(); }
    });
    this.render();
  }
  disconnectedCallback() { this.unsub?.(); }

  onKeyDown(e) {
    if (e.key !== "Enter" && e.key !== " ") return;
    const target = e.target.closest("[data-act]");
    if (!target || target.matches("button,input")) return;
    e.preventDefault();
    target.click();
  }

  onClick(e) {
    const t = e.target.closest("[data-act]");
    if (!t) return;
    const act = t.dataset.act;
    if (act === "project-new-session") {
      e.stopPropagation();
      // A pi project's new session from the sidebar starts in its first repository; the Project menu offers the others.
      const first = groupMembers(t.dataset.id)[0];
      if (first) newProjectSession(first.id);
      else openProjectMenu(t.dataset.id); // no repository yet: add one first
      return;
    }
    if (act === "clear-search") { this.clearSearch(); return; }
    if (act === "close-row") {
      e.stopPropagation();
      if (t.dataset.kind === "remote") {
        store.set({
          confirm: {
            type: "closeRemote",
            id: t.dataset.id,
            label: t.dataset.label || "Session",
            device: t.dataset.device || "device",
            error: null,
          },
        });
        return;
      }
      void closeConversation(t.dataset.id, t.dataset.kind);
      return;
    }
    if (act === "inbox-read") {
      e.stopPropagation();
      const item = store.inboxItems.find(entry => entry.id === t.dataset.id);
      if (item) markInboxRead(item);
      return;
    }
    if (act === "inbox-item") { store.set({ view: "inbox", inboxItem: t.dataset.id, drawerOpen: false }); return; }
    if (act === "mem") { store.set({ view: "mem", drawerOpen: false }); return; }
    if (act === "collapse") {
      e.preventDefault();
      e.stopPropagation();
      store.set(mobile() ? { drawerOpen: false } : { railOpen: !store.state.railOpen });
    }
    else if (act === "search") {
      e.preventDefault();
      e.stopPropagation();
      store.set({ railOpen: true });
      requestAnimationFrame(() => this.querySelector(".rail-search")?.focus());
    }
    else if (act === "chats-menu") openChatsMenu();
    else if (act === "open-browse") openBrowse();
    else if (act === "browse-search") openBrowse({ tab: "closed", q: store.state.query || "" });
    else if (act === "project-sessions") openBrowse({ project: t.dataset.project });
    else if (act === "open-idle-project") openNew({ project: t.dataset.project });
    else if (act === "restore-chat-row") {
      const id = t.dataset.id;
      if (id) void restoreConversation(id).then(res => { if (res) selectChat(id); });
    }
    else if (act === "side") {
      const room = t.dataset.side;
      if (!mobile() && !store.state.railOpen) store.state.railOpen = true;
      store.setSideRoom(room);
    }
    else if (act === "role-row") {
      const role = (store.state.roles || []).find(r => r.id === t.dataset.id);
      if (role?.state === "conflict") store.set({ rolePanel: role.id, drawerOpen: false });
      else if (role) openNew({ project: role.project, target: `role:${role.id}` });
    }
    else if (act === "category") {
      // Collapsed, the first tap shows a category's sessions and the next opens it, so a double click opens it outright.
      if (t.getAttribute("aria-expanded") === "false") store.set({ sideCategory: t.dataset.key });
      else openCategory(t.dataset);
    }
    else if (act === "side-collapse") store.setSideCollapsed(!store.state.sideCollapsed);
    else if (act === "work-toggle") {
      store.setOpenTree(t.dataset.key, t.dataset.open !== "1");
    }
    else if (act === "new-chat" && hasChoices()) openNew();
    else if (act === "new-chat") newChat().catch(err => store.setError(`Could not create chat: ${err.message || err}`));
    else if (act === "repo-picker") {
      if (store.state.piProjectsEnabled) void newPiProject();
      else store.set({ repoPickerOpen: true, drawerOpen: false });
    }
    else if (act === "settings") store.set({ view: "settings", drawerOpen: false });
    else if (act === "toggle-tree") {
      e.stopPropagation();
      const id = t.dataset.treeId;
      if (!id) return;
      store.state.openTree[id] = !store.state.openTree[id];
      if (store.state.openTree[id]) wakeEarly(groupMembers(id)[0] || sidebarEntry(id) || store.state.projects.find(p => p.id === id));
      store.notify("state");
    } else if (act === "project-menu") {
      e.stopPropagation();
      wakeEarly(groupMembers(t.dataset.id)[0] || sidebarEntry(t.dataset.id) || store.state.projects.find(p => p.id === t.dataset.id));
      openProjectMenu(t.dataset.id);
    } else if (act === "project-row") {
      const id = t.dataset.id;
      if (!id) return;
      store.state.openTree[id] = !store.state.openTree[id];
      if (store.state.openTree[id]) wakeEarly(groupMembers(id)[0] || sidebarEntry(id) || store.state.projects.find(p => p.id === id));
      store.notify("state");
    }
    else if (act === "session-row") {
      selectSession(t.dataset.pid, t.dataset.id, { showOperation: true });
    } else if (act === "chat-row") selectChat(t.dataset.id);
    else if (act === "remote-row") selectRemoteSession(t.dataset.id);
    else if (act === "machine-history") store.set({ machinePanel: { device: t.dataset.device, tab: "history", project: "" }, drawerOpen: false });
    else if (act === "role-details") store.set({ rolePanel: t.dataset.id, drawerOpen: false });
    else if (act === "cluster") store.set({ view: "settings", settingsCategory: "workers", drawerOpen: false });
    else if (act === "open-prime") { e.stopPropagation(); void openPrimeConversation(t.dataset.agent); }
    else if (act === "prime-panel") { e.stopPropagation(); store.set({ primePanelAgent: t.dataset.agent, drawerOpen: false }); }
  }

  clearSearch() {
    const input = this.querySelector(".rail-search");
    store.state.query = "";
    if (input) { input.value = ""; input.focus(); }
    this.renderResults();
  }

  count(nodes) { return nodes.reduce((n, x) => n + (unlisted(x) ? 0 : 1) + this.count(x.children), 0); }

  sessionRows(p, nodes, depth, q, out, forceAll = false) {
    for (const n of nodes) {
      if (unlisted(n)) continue;
      const direct = !q || fuzzyMatch(n.title, q);
      const descendant = q && (n.children || []).some(child => nodeMatches(child, q));
      if (q && !forceAll && !direct && !descendant) continue;
      const kids = n.children.length > 0;
      const open = !!store.state.openTree[n.id];
      const sel = store.state.sessionId === n.id && !store.state.chatId && store.state.view === "chat";
      const streaming = store.transcript(n.id).streaming;
      const unread = !!store.state.unread[n.id];
      const closing = closesInFlight.has(n.id);
      const dotStyle = streamingPhaseStyle(n.id, streaming, n.activityAt || n.updatedAt);
      const dotAttrs = streaming ? ` role="img" aria-label="Running"` : unread ? ` role="img" aria-label="Unread reply"` : ` aria-hidden="true"`;
      out.push(`<div class="row-wrap nested" style="margin-left:${20 + depth * 14}px">
        <div class="row ${sel ? "active " : ""}${streaming ? "streaming " : ""}${unread ? "unread " : ""}${closing ? "closing" : ""}" role="button" tabindex="0" ${closing ? `aria-busy="true"` : ""} ${kids ? `aria-expanded="${open || !!q}"` : ""} data-act="session-row" data-id="${esc(n.id)}" data-pid="${esc(n.pid || p.id)}" data-kids="${kids ? 1 : 0}">
          <span class="caret" ${kids ? `data-act="toggle-tree" data-tree-id="${esc(n.id)}" role="button" tabindex="0" aria-label="${open ? "Collapse" : "Expand"} ${esc(n.title)}"` : ""}>${kids ? icon("chevronRight") : ""}</span>
          <span class="live-dot"${dotAttrs}${dotStyle}></span>
          <span class="lbl">${esc(n.title)}</span>
          <button class="row-close" data-act="close-row" data-kind="session" data-pid="${esc(n.pid || p.id)}" data-id="${esc(n.id)}"
            data-label="${esc(n.title)}" data-branch="${esc(n.branch || "")}" title="${closing ? "Closing…" : "Close"}" aria-label="Close ${esc(n.title)}" ${closing ? "disabled" : ""}>${icon("close")}</button>
        </div></div>`);
      // Children belong to the same repository as their parent.
      if (kids && (open || q || forceAll)) this.sessionRows(p, n.pid ? n.children.map(c => ({ ...c, pid: n.pid })) : n.children, depth + 1, forceAll ? "" : q, out, forceAll);
    }
  }

  render() {
    const s = store.state;
    const isMobile = mobile();
    const collapsed = !s.railOpen && !isMobile;
    if (this.dataset.layout !== "rail") {
      this.dataset.layout = "rail";
      const rooms = [
        ["inbox", "Inbox", "inbox"],
        ["machines", "Machines", "machines"],
        ["projects", "Projects", "projects"],
        ["primes", "Primes", "primes"],
        ["workers", "Workers", "workers"],
        ["chats", "Chats", "chats"],
      ];
      const roomBtn = ([id, title, ic]) => `<button type="button" class="room-btn" data-act="side" data-side="${id}" title="${title}" aria-label="${title}" aria-pressed="false">${icon(ic)}${id === "inbox" ? `<span class="room-badge" hidden></span>` : ""}</button>`;
      setHTML(this, `<aside class="rail">
        <nav class="room-rail" aria-label="Views">
          <button type="button" class="rail-logo room-rail-logo" data-act="collapse" title="Toggle sidebar" aria-label="Toggle sidebar">π</button>
          <div class="room-group">${rooms.slice(0, 3).map(roomBtn).join("")}</div>
          <div class="room-sep" aria-hidden="true"></div>
          <div class="room-group">${rooms.slice(3).map(roomBtn).join("")}</div>
          <div class="room-spacer" aria-hidden="true"></div>
          <div class="room-util">
            <button type="button" class="room-btn" data-act="mem" title="Past sessions (mem)" aria-label="Past sessions" hidden>${icon("memory")}<span class="room-util-label">Past sessions</span></button>
            <button type="button" class="room-btn" data-act="settings" title="Settings" aria-label="Settings">${icon("settings")}<span class="room-util-label">Settings</span></button>
          </div>
        </nav>
        <div class="rail-pane">
          <div class="rail-head">
            <div class="rail-room-title">Projects</div>
            <div class="rail-head-acts">
              <button type="button" class="ghost-btn rail-desktop-collapse" data-act="collapse" title="Collapse list" aria-label="Collapse list">${icon("sidebar")}</button>
              <button type="button" class="ghost-btn rail-mobile-close" data-act="collapse" title="Close sidebar" aria-label="Close sidebar">${icon("close")}</button>
            </div>
          </div>
          <div class="rail-actions">
            <div class="rail-search-wrap">${icon("search")}<input class="rail-search" type="search" placeholder="Search" aria-label="Filter chats and sessions"><button class="rail-search-clear" data-act="clear-search" title="Clear filter" aria-label="Clear filter" hidden>${icon("close")}</button></div>
            <button type="button" class="rail-act-btn rail-history-btn" data-act="open-browse" title="History: closed sessions, projects, machines &amp; primes" aria-label="History">${icon("history")}</button>
            <button type="button" class="rail-act-btn rail-new-btn" data-act="new-chat" title="New" aria-label="New">${icon("plus")}<span>New</span></button>
          </div>
          <div class="rail-scroll">
            <div class="side-work">
              <div class="work-list"></div>
              <div class="projects-section">
                <div class="sec-head"><div class="sec-label">Projects</div><button class="sec-act" data-act="repo-picker" title="New project" aria-label="New project">${icon("plus")}</button></div>
                <div class="projects-list"></div>
              </div>
            </div>
            <div class="side-chats">
              <div class="chats-list"></div>
              <div class="row-wrap chats-head"><div class="row quiet" role="button" tabindex="0" data-act="chats-menu"><span class="lbl">Closed chats</span></div></div>
            </div>
          </div>
          <button class="side-collapse" data-act="side-collapse" hidden></button>
        </div>
      </aside>`);
    }
    const rail = this.querySelector("aside.rail");
    if (rail) {
      const hiddenDrawer = isMobile && !s.drawerOpen;
      rail.classList.toggle("drawer-open", isMobile && s.drawerOpen);
      rail.classList.toggle("rail-collapsed", collapsed);
      rail.inert = hiddenDrawer;
      rail.setAttribute("aria-hidden", String(hiddenDrawer));
    }
    const inp = this.querySelector(".rail-search");
    if (inp && inp.value !== s.query && document.activeElement !== inp) inp.value = s.query;
    const newChatBtn = this.querySelector(".rail [data-act='new-chat']");
    if (newChatBtn) {
      newChatBtn.disabled = creatingChat;
      newChatBtn.setAttribute("aria-busy", String(creatingChat));
      const label = creatingChat ? "Creating chat…" : "New";
      newChatBtn.title = label;
      newChatBtn.setAttribute("aria-label", label);
    }
    this.renderResults();
  }

  renderProjectRow(p, { q, indent = 0, sessionDepth = 0, allowNew = true, out }) {
    const s = store.state;
    const nameMatch = !q || fuzzyMatch(p.name, q);
    if (q && !nameMatch && !p.sessions.some(n => nodeMatches(n, q))) return false;
    const open = !!s.openTree[p.id] || !!q;
    const active = s.view === "chat" && (s.projectId === p.id || (p.members || []).some(m => m.id === s.projectId)) && !s.chatId;
    const creating = creatingSession.has(p.id) || (p.members || []).some(m => creatingSession.has(m.id));
    const newBtn = allowNew
      ? `<button class="row-new" data-act="project-new-session" data-id="${esc(p.id)}" data-tip="${creating ? "Starting session…" : "New session"}" aria-label="New session in ${esc(p.name)}" ${creating ? `disabled aria-busy="true"` : ""}>${icon("plus")}</button>`
      : "";
    const style = indent ? `margin-top:1px;margin-left:${indent}px` : "margin-top:1px";
    out.push(`<div class="row-wrap${indent ? " nested" : ""}" style="${style}">
      <div class="row mono ${active && !open ? "active" : ""}" role="button" tabindex="0" aria-expanded="${open}" data-act="project-row" data-id="${esc(p.id)}">
        <span class="caret" data-act="toggle-tree" data-tree-id="${esc(p.id)}" role="button" tabindex="0" aria-label="${open ? "Collapse" : "Expand"} ${esc(p.name)}">${icon("chevronRight")}</span>
        <span class="lbl">${esc(p.name)}</span>
        <button class="row-new row-more" data-act="project-menu" data-id="${esc(p.id)}" data-tip="Project menu" aria-label="Menu for ${esc(p.name)}">${icon("more")}</button>
        ${newBtn}
      </div></div>`);
    if (open) this.sessionRows(p, p.sessions, sessionDepth, nameMatch ? "" : q, out, !!q && nameMatch);
    return true;
  }

  renderResults() {
    if (this.dataset.layout !== "rail") return;
    const s = store.state;
    const q = s.query.trim().toLowerCase();
    const clear = this.querySelector(".rail-search-clear");
    if (clear) clear.hidden = !s.query;
    const primeNames = primeProjectNames(s.primes);
    const roleWorkers = new Set((s.roles || []).map(r => r.workspace).filter(Boolean));
    const nonPrimeProjects = sidebarProjects(s.projects).filter(p => !roleWorkers.has(p.workspace) && !primeNames.has(p.group || p.name));
    const machinesMode = !!s.sync?.configured || (s.remoteMachines || []).length > 0 || (s.remoteSessions || []).length > 0;
    const projRows = [];
    if (!machinesMode) {
      for (const p of nonPrimeProjects) {
        this.renderProjectRow(p, { q, out: projRows });
      }
    }
    this.renderWork(q, machinesMode ? nonPrimeProjects : [], machinesMode);
    this.renderChats(q);
    const projectsSection = this.querySelector(".projects-section");
    if (projectsSection) projectsSection.hidden = machinesMode;
    setHTML(this.querySelector(".projects-list"), projRows.join(""));
    this.renderSides(q);
  }

  /** One conversation: calm, chip-free row. Context chips belong in the chat header bar, not the sidebar. */
  conversationRow(item, { nested = false, meta = "", sub = "", inbox = false } = {}) {
    const s = store.state;
    const act = inbox ? "inbox-item" : { remote: "remote-row", session: "session-row", chat: "chat-row", "prime-run": "prime-panel" }[item.kind];
    const selected = inbox && s.view === "inbox" ? item.id === s.inboxItem : s.view === "chat" && !s.archivedSession && item.id === store.activeKey();
    const closing = closesInFlight.has(item.id);
    const state = itemState(item);
    const dot = { waiting: "Waiting for your answer", streaming: "Running", unread: "Unread reply" }[state];
    const dotStyle = streamingPhaseStyle(item.id, state === "streaming", item.updatedAt || item.activityAt);
    const dotAttrs = dot ? ` role="img" aria-label="${dot}"` : ` aria-hidden="true"`;
    return `<div class="row-wrap"><div class="row conversation ${nested ? "nested" : ""} ${sub ? "has-sub" : ""} ${selected ? "active" : ""} ${state} ${closing ? "closing" : ""}" role="button" tabindex="0" ${closing ? `aria-busy="true"` : ""} ${selected ? `aria-current="true"` : ""} data-act="${act}" data-id="${esc(item.id)}" ${item.pid ? `data-pid="${esc(item.pid)}"` : ""} ${item.prime ? `data-agent="${esc(item.prime)}"` : ""} title="${esc([item.title, item.project, item.tag].filter(Boolean).join(" · "))}">
      <span class="live-dot"${dotAttrs}${dotStyle}></span><span class="row-body"><span class="lbl">${inbox && item.todo ? `<span class="todo-flag" title="To do">⚑</span> ` : ""}${esc(item.title)}</span>${sub ? `<span class="row-sub">${esc(sub)}</span>` : ""}</span>${meta ? `<span class="row-meta">${esc(meta)}</span>` : ""}
      ${inbox ? `<button class="row-close inbox-read" data-act="inbox-read" data-id="${esc(item.id)}" title="Mark read" aria-label="Mark ${esc(item.title)} read">${icon("check")}</button>` : item.kind === "prime-run" ? "" : `<button class="row-close" data-act="close-row" data-kind="${item.kind}" data-id="${esc(item.id)}" data-label="${esc(item.title)}" data-device="${esc(item.device || "")}" title="Close" aria-label="Close ${esc(item.title)}" ${closing ? "disabled" : ""}>${icon("close")}</button>`}
    </div></div>`;
  }

  /** A category's heading, which opens the category. Returns whether its rows show: all do, unless the sidebar is collapsed to one. */
  categoryHeading(out, { key, label, kind, target, items = [], count = items.length, q = "", state }) {
    const { sideCollapsed, sideCategory } = store.state;
    const current = items.some(item => item.id === store.activeKey());
    const open = !!q || !sideCollapsed || (sideCategory ? sideCategory === key : current);
    this.categories++;
    const shown = open ? "" : state;
    const data = Object.entries(target).map(([name, value]) => `data-${name}="${esc(value)}"`).join(" ");
    out.push(`<div class="row-wrap"><div class="row category ${kind} ${shown}" role="button" tabindex="0" ${sideCollapsed && !q ? `aria-expanded="${open}"` : ""} data-act="category" data-key="${esc(key)}" ${data} title="${open ? `Open ${esc(label)}` : `Show ${esc(label)}`}">
      <span class="lbl">${esc(label)}</span>${this.stateDot(shown)}<span class="count">${count}</span></div></div>`);
    return open;
  }

  groupRows(out, { items, q, metaOf = () => "", state = rollupState(items), ...heading }) {
    if (this.categoryHeading(out, { items, q, state, ...heading })) out.push(...items.map(item => this.conversationRow(item, { nested: true, meta: metaOf(item) })));
  }

  renderWork(q, legacyProjects, machinesMode = false) {
    const s = store.state;
    const model = workModel(s, {
      legacyProjects,
      includeLegacy: !machinesMode,
      hidden: unlisted,
      streaming: id => store.transcript(id).streaming,
    });
    const { machines, roles, workers, primes, needsYou } = model;
    if (this.lastActive !== store.activeKey()) {
      this.lastActive = store.activeKey();
      s.sideCategory = null;
    }
    this.categories = 0;
    this.needsYouCount = needsYou.length;
    store.inboxItems = needsYou;
    this.hasMachinesLens = machines.length > 0;
    this.hasPrimes = primes.length > 0;
    this.hasWorkers = roles.length > 0;
    const rawRoom = s.sideTab === "chats" ? "chats" : (s.sideRoom || s.workLens || "projects");
    const roomAvailable = {
      inbox: true,
      machines: this.hasMachinesLens,
      projects: true,
      primes: this.hasPrimes,
      workers: this.hasWorkers,
      chats: true,
    };
    this.room = roomAvailable[rawRoom] ? rawRoom : "projects";
    const out = [];
    if (q) {
      this.renderByProject(out, q, model);
      out.push(...machines.filter(m => fuzzyMatch(m.device, q)).map(m => this.idleMachineRow(m)));
      out.push(...roles.filter(r => fuzzyMatch(r.name, q)).map(r => this.idleRoleRow(r)));
      out.push(`<div class="row-wrap"><div class="row quiet" role="button" tabindex="0" data-act="browse-search"><span class="lbl">Search closed sessions…</span></div></div>`);
    } else if (this.room === "inbox") {
      this.renderInbox(out, needsYou);
    } else if (this.room === "machines") {
      this.renderByMachine(out, model);
    } else if (this.room === "primes") {
      this.renderPrimes(out, primes);
    } else if (this.room === "workers") {
      this.renderWorkersRoom(out, workers, roles);
    } else if (this.room === "projects") {
      this.renderByProject(out, "", model);
    }
    if (!q && !out.length && this.room !== "chats" && machinesMode) out.push(`<div class="side-empty">No open sessions.</div>`);
    setHTML(this.querySelector(".work-list"), out.join(""));

    const collapse = this.querySelector(".side-collapse");
    collapse.hidden = !!q || this.room === "chats" || this.room === "inbox" || (this.categories < 2 && !s.sideCollapsed);
    setHTML(collapse, `${icon(s.sideCollapsed ? "chevronRight" : "chevronDown")}<span>${s.sideCollapsed ? "Show all" : "Collapse"}</span>`);
    collapse.title = s.sideCollapsed ? "Show every category's sessions" : "Show only the current category's sessions";
  }

  renderInbox(out, needsYou) {
    if (!needsYou.length) out.push(`<div class="side-empty">All caught up.</div>`);
    for (const item of needsYou) {
      out.push(this.conversationRow(item, { sub: inboxPreview(item), meta: item.device || item.project || "", inbox: true }));
    }
  }

  renderByProject(out, q, { primes, projects, idleProjects, standalone }) {
    const metaOf = item => item.device || "";
    const matching = (name, items) => !q || fuzzyMatch(name, q) ? items : items.filter(item => fuzzyMatch(item.title, q) || fuzzyMatch(item.tag, q));
    for (const p of primes) {
      if (q && !fuzzyMatch(p.name, q) && !p.items.some(item => fuzzyMatch(item.title, q))) continue;
      if (!q && !p.conversation) continue;
      out.push(this.primeRow(p));
    }
    for (const p of projects) {
      const items = matching(p.name, p.items);
      if (!items.length) continue;
      this.groupRows(out, { key: `work:${p.name}`, target: { project: p.name }, label: p.name, kind: "project", items, q, metaOf });
    }
    const loose = matching("Standalone", standalone);
    if (loose.length) this.groupRows(out, { key: "work-standalone", target: { project: "" }, label: "Standalone", kind: "project standalone", items: loose, q, metaOf });
    for (const name of q ? idleProjects.filter(name => fuzzyMatch(name, q)) : []) {
      out.push(`<div class="row-wrap"><div class="row project quiet" role="button" tabindex="0" data-act="open-idle-project" data-project="${esc(name)}"><span class="lbl">${esc(name)}</span><span class="count">New</span></div></div>`);
    }
  }

  renderByMachine(out, { machines }) {
    const metaOf = item => item.project || "";
    for (const m of machines) {
      if (!m.items.length) { out.push(this.idleMachineRow(m)); continue; }
      const count = m.hostOnline ? m.items.length : `${m.items.length} · host offline`;
      this.groupRows(out, { key: `machine:${m.device}`, target: { device: m.device }, label: m.device, kind: "machine", items: m.items, count, metaOf });
    }
  }

  primeRow(p) {
    const s = store.state;
    const status = itemState(p);
    const activePrime = s.view === "chat" && store.inProject() ? activePrimeForSession(s.sessionId, store.project())?.prime?.agent : null;
    const active = activePrime === p.name || s.primePanelAgent === p.name;
    return `<div class="row-wrap"><div class="row conversation prime ${status} ${active ? "active" : ""}" role="button" tabindex="0" ${active ? `aria-current="true"` : ""} data-act="open-prime" data-agent="${esc(p.name)}" title="${esc(p.name)}">${this.stateDot(status) || `<span class="live-dot" aria-hidden="true"></span>`}<span class="row-body"><span class="lbl">${esc(p.name)}</span></span></div></div>`;
  }

  renderPrimes(out, primes) {
    if (!primes.length) { out.push(`<div class="side-empty">No primes configured.</div>`); return; }
    for (const p of primes) out.push(this.primeRow(p));
  }

  renderWorkersRoom(out, workers, roles) {
    if (!roles.length) { out.push(`<div class="side-empty">No role workers configured.</div>`); return; }
    const awakeIds = new Set(workers.map(w => w.id));
    if (workers.length) {
      out.push(`<div class="sec-head"><div class="sec-label">Active</div></div>`);
      for (const w of workers) {
        const status = rollupState(w.items);
        const latest = w.items.find(item => itemState(item) === status && status) || [...w.items].sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")))[0];
        const target = latest ? `data-act="session-row" data-id="${esc(latest.id)}" data-pid="${esc(latest.pid)}"` : `data-act="role-details" data-id="${esc(w.id)}"`;
        out.push(`<div class="row-wrap"><div class="row conversation worker ${status}" role="button" tabindex="0" ${target} title="${esc(latest ? `Latest run: ${latest.title}` : `${w.name}: access, run or stop`)}">${this.stateDot(status) || `<span class="live-dot" aria-hidden="true"></span>`}<span class="row-body"><span class="lbl">${esc(latest?.title || w.name)}</span></span><span class="row-meta">${esc(w.project || "")}</span></div></div>`);
      }
    }
    const sleeping = roles.filter(r => !awakeIds.has(r.id));
    if (sleeping.length) {
      if (workers.length) out.push(`<div class="sec-head"><div class="sec-label">Available</div></div>`);
      for (const r of sleeping) out.push(this.idleRoleRow(r));
    }
  }

  stateDot(state) {
    return state ? `<span class="live-dot" role="img" aria-label="${{ waiting: "Waiting for your answer", streaming: "Running", unread: "Unread reply" }[state]}"></span>` : "";
  }

  idleMachineRow(m) {
    return `<div class="row-wrap"><div class="row machine quiet" role="button" tabindex="0" data-act="machine-history" data-device="${esc(m.device)}" title="Past sessions and sign-ins on ${esc(m.device)}"><span class="lbl">${esc(m.device)}</span><span class="count">${m.online ? m.items.length || "idle" : "offline"}</span></div></div>`;
  }

  idleRoleRow(r) {
    return `<div class="row-wrap"><div class="row role quiet" role="button" tabindex="0" data-act="role-row" data-id="${esc(r.id)}" title="${esc(r.state === "conflict" ? `What is wrong with ${r.name}` : `Run ${r.name} in ${r.project}`)}"><span class="lbl">${esc(r.name)}</span><span class="row-meta">${esc(r.project)}</span></div></div>`;
  }

  renderChats(q) {
    const s = store.state;
    const chats = s.chats.filter(chat => !q || fuzzyMatch(chat.title, q)).map(chat => ({ ...chat, kind: "chat", streaming: !!store.transcript(chat.id).streaming, unread: !!s.unread[chat.id] }));
    this.chatsNeedYou = chats.some(chat => chat.unread);
    const out = [];
    for (const [heading, list] of chatGroups(chats)) {
      const more = heading === "Older" && !q && !s.openTree["chats-older"];
      if (more) out.push(`<div class="row-wrap"><div class="row quiet" role="button" tabindex="0" data-act="work-toggle" data-key="chats-older" data-open="0"><span class="lbl">${list.length} older chat${list.length === 1 ? "" : "s"}</span></div></div>`);
      else out.push(`<div class="sec-head"><div class="sec-label">${heading}</div></div>`, ...list.map(chat => this.conversationRow(chat)));
    }
    if (q) {
      const closedMatches = (s.endedChats || []).filter(chat => fuzzyMatch(chat.title, q));
      if (closedMatches.length) {
        out.push(`<div class="sec-head"><div class="sec-label">Closed chats</div></div>`);
        for (const chat of closedMatches) {
          out.push(`<div class="row-wrap"><div class="row quiet" role="button" tabindex="0" data-act="restore-chat-row" data-id="${esc(chat.id)}"><span class="lbl">${esc(chat.title)}</span><span class="count">Open</span></div></div>`);
        }
      }
    }
    setHTML(this.querySelector(".chats-list"), out.join(""));
  }

  renderSides(q) {
    const room = this.room || "projects";
    const titles = { inbox: "Inbox", machines: "Machines", projects: "Projects", primes: "Primes", workers: "Workers", chats: "Chats" };
    const titleEl = this.querySelector(".rail-room-title");
    if (titleEl) titleEl.textContent = q ? "Search" : (titles[room] || "Projects");
    const showChats = room === "chats";
    this.querySelector(".side-work").hidden = !q && showChats;
    this.querySelector(".side-chats").hidden = !q && !showChats;
    const visible = {
      inbox: true,
      machines: this.hasMachinesLens,
      projects: true,
      primes: this.hasPrimes,
      workers: this.hasWorkers,
      chats: true,
    };
    for (const button of this.querySelectorAll(".room-rail [data-side]")) {
      const id = button.dataset.side;
      button.hidden = !visible[id];
      button.setAttribute("aria-pressed", String(!q && id === room));
    }
    const mem = this.querySelector(".room-rail [data-act='mem']");
    if (mem) {
      mem.hidden = !store.state.memAvailable;
      mem.setAttribute("aria-pressed", String(store.state.view === "mem"));
    }
    const badge = this.querySelector(".room-badge");
    if (badge) {
      badge.hidden = !this.needsYouCount;
      badge.textContent = this.needsYouCount > 99 ? "99+" : String(this.needsYouCount || "");
    }
  }
}

/* ---------------- header ---------------- */
class PiHeader extends HTMLElement {
  connectedCallback() {
    this.onOutside = e => { if (this.menuOpen && !e.target.closest?.(".bar-menu")) { this.menuOpen = false; this.render(); } };
    document.addEventListener("pointerdown", this.onOutside);
    this.unsub = store.subscribe(w => { if (w === "state" || w === "transcript") this.render(); });
    this.addEventListener("click", e => this.onClick(e));
    this.addEventListener("keydown", e => {
      if ((e.key === "Enter" || e.key === " ") && !e.target.matches("button,input,select")) {
        const t = e.target.closest("[data-act]");
        if (t) { e.preventDefault(); t.click(); }
      }
    });
    this.render();
  }
  disconnectedCallback() {
    this.unsub?.();
    document.removeEventListener("pointerdown", this.onOutside);
  }

  async onClick(e) {
    // The whole header row opens the session panel. A tap with no button under it
    // counts too: the header may have re-rendered between press and release, which
    // leaves the click on <pi-header> itself rather than inside the header.
    const t = e.target.closest("[data-act]");
    const primeInfo = store.inProject() ? activePrimeForSession(store.state.sessionId, store.project()) : null;
    const act = t ? t.dataset.act : primeInfo ? "prime-panel" : store.inProject() && store.project() ? "session-panel" : null;
    if (!act) return;
    if (act !== "conversation-menu" && this.menuOpen) { this.menuOpen = false; this.render(); }
    if (act === "conversation-menu") {
      e.stopPropagation();
      this.menuOpen = !this.menuOpen;
      this.render();
    } else if (act === "close-conversation") {
      e.stopPropagation();
      const { kind, id, label, device } = t.dataset;
      if (kind === "remote") store.set({ confirm: { type: "closeRemote", id, label, device, error: null } });
      else void closeConversation(id, kind);
    } else if (act === "toggle-todo") {
      e.stopPropagation();
      const todo = this.todoTarget();
      if (!todo) return;
      const on = !isTodo(todo.id);
      if (await setTodo(todo, on)) toast(on ? "Added to your Inbox." : "Removed from your Inbox.");
    } else if (act === "inbox-open" || act === "inbox-read") {
      e.stopPropagation();
      const item = store.inboxItems.find(entry => entry.id === store.state.inboxItem);
      if (item) act === "inbox-open" ? void openInboxItem(item) : markInboxRead(item);
    } else if (act === "machine-details") {
      e.stopPropagation();
      store.set({ machinePanel: { device: t.dataset.device, tab: "history", project: "" } });
    } else if (act === "role-details") {
      e.stopPropagation();
      store.set({ rolePanel: t.dataset.id });
    } else if (act === "sidebar-toggle") {
      e.preventDefault();
      e.stopPropagation();
      store.set(mobile()
        ? { drawerOpen: !store.state.drawerOpen }
        : { railOpen: !store.state.railOpen });
    } else if (act === "settings") {
      store.set({ view: "settings" });
    } else if (act === "prime-panel") {
      const agent = t?.dataset.agent || primeInfo?.prime?.agent;
      if (agent) store.set({ primePanelAgent: agent, drawerOpen: false });
    } else if (act === "session-panel") {
      const p = store.project();
      if (p) openSessionPicker(p.id, { mode: "switch", sourceSessionId: store.state.sessionId });
      void refreshState().catch(() => {});
    } else if (act === "files") {
      e.stopPropagation();
      this.dispatchEvent(new CustomEvent("toggle-files", { bubbles: true }));
    } else if (act === "resume-archived") {
      e.stopPropagation();
      const arch = store.state.archivedSession;
      if (!arch) return;
      try {
        await api.resumeOnMachine(arch.device, arch.sessionId);
        toast(`Resuming session on ${arch.device}…`);
        openSpawnedRemoteSession({
          sessionId: arch.sessionId,
          device: arch.device,
          cwd: arch.cwd || "",
          cwdShort: arch.cwdShort || "",
          project: arch.project || null,
          title: arch.title || "Resuming…",
          model: arch.model || null,
        });
      } catch (err) {
        store.setError(`Could not resume session: ${err.message || err.error || err}`);
      }
    } else if (act === "graduate-chat") {
      e.stopPropagation();
      const chat = store.state.chats.find(x => x.id === store.state.chatId);
      if (chat) store.set({ graduateChat: { id: chat.id, title: chat.title } });
    }
  }

  sessionContext() {
    const p = store.project();
    const node = store.findSession(store.state.sessionId);
    if (!p) return null;
    return p.contexts?.find(context => context.id === node?.contextId)
      || p.contexts?.find(context => context.path === node?.workspacePath)
      || p.contexts?.find(context => context.kind === "checkout")
      || p.contexts?.[0]
      || null;
  }

  sessionBranch() {
    return this.sessionContext()?.branch || null;
  }

  contextLabel(context, project) {
    if (context?.kind === "unavailable") return "Unavailable context";
    return `${project.name} · ${context?.branch || "detached HEAD"}`;
  }

  /** The open conversation, as a to do remembers it. */
  todoTarget() {
    const s = store.state;
    if (s.view === "inbox") {
      const item = store.inboxItems.find(entry => entry.id === s.inboxItem);
      return item && ["remote", "session", "chat"].includes(item.kind) ? { id: item.id, kind: item.kind, title: item.title, device: item.device || "", project: item.project || "" } : null;
    }
    if (s.view !== "chat" || s.archivedSession) return null;
    const remote = store.remoteSession();
    if (remote) return { id: remote.id, kind: "remote", title: remote.title, device: remote.device, project: remote.project || "" };
    const chat = s.chats.find(item => item.id === s.chatId);
    if (chat) return { id: chat.id, kind: "chat", title: chat.title || "Chat" };
    const project = store.inProject() ? store.project() : null;
    const node = project && store.findSession(s.sessionId);
    return node ? { id: node.id, kind: "session", title: node.title, project: project.group || project.name } : null;
  }

  menuHtml(label, items) {
    return `<div class="bar-menu"><button class="ghost-btn" data-act="conversation-menu" title="More" aria-label="More for ${esc(label)}" aria-haspopup="menu" aria-expanded="${!!this.menuOpen}">${icon("more")}</button>${this.menuOpen ? `<div class="bar-menu-list" role="menu">${items.join("")}</div>` : ""}</div>`;
  }

  /** Inbox and mem: the header names what is shown and carries its actions, so the page below is only text. */
  renderReading() {
    const s = store.state;
    const item = s.view === "inbox" ? store.inboxItems.find(entry => entry.id === s.inboxItem) : null;
    const title = item ? item.title : s.view === "mem" ? "Past sessions" : "Inbox";
    const sub = item ? [item.device, item.project].filter(Boolean).join(" · ") : "";
    const todo = item && this.todoTarget();
    const open = mobile() ? s.drawerOpen : s.railOpen;
    setHTML(this, `<header class="bar">
      <button class="hamburger" data-act="sidebar-toggle" title="${open ? "Collapse sidebar" : "Expand sidebar"}" aria-label="${open ? "Collapse sidebar" : "Expand sidebar"}" aria-expanded="${open}">${icon("sidebar")}</button>
      <div class="bar-main"><div class="bar-title"><span>${esc(title)}</span></div>${sub ? `<div class="bar-sub"><span class="workspace-state">${esc(sub)}</span></div>` : ""}</div>
      ${item ? `<button class="btn btn-secondary btn-sm header-action-btn" data-act="inbox-open">Open</button>${this.menuHtml(title, [
        todo ? `<button type="button" role="menuitem" data-act="toggle-todo">${isTodo(item.id) ? "Clear to do" : "Mark as to do"}</button>` : "",
        `<button type="button" role="menuitem" data-act="inbox-read">Mark read</button>`,
      ])}` : ""}
    </header>`);
  }

  render() {
    if (store.state.view === "inbox" || store.state.view === "mem") { this.renderReading(); return; }
    const s = store.state;
    const p = store.project();
    const inProject = store.inProject() && p;
    const chat = s.chats.find(x => x.id === s.chatId);
    const liveRemote = store.remoteSession();
    const remoteMeta = liveRemote || (s.remoteSessionId ? s.remoteSessionMeta : null);
    const archived = s.archivedSession;
    const node = inProject ? store.findSession(s.sessionId) : null;
    const primeInfo = inProject ? activePrimeForSession(s.sessionId, p) : null;
    const role = inProject ? (s.roles || []).find(r => r.workspace && r.workspace === p.workspace) : null;
    const title = s.view === "settings" ? "Settings"
      : archived ? archived.title
      : remoteMeta ? remoteMeta.title
      : chat ? chat.title
      : primeInfo?.kind === "conversation" ? (node?.title || primeInfo.prime.agent)
      : node ? runTitle(node.title, role) : (s.chatId ? "New chat" : (p ? p.name : "Chat"));
    const chip = (text, cls = "") => `<span class="hdr-chip${cls ? ` ${cls}` : ""}">${esc(text)}</span>`;
    const archivedLine = archived ? (() => {
      const sub = archived.project ? chip(archived.project) : "";
      return `<span class="workspace-trigger">${chip(archived.device)}${sub}<span class="archived-badge">History · read-only</span></span>`;
    })() : "";
    const remoteLine = !archived && s.remoteSessionId ? (() => {
      const dev = remoteMeta?.device || "Device";
      const proj = remoteMeta?.project ? chip(remoteMeta.project) : "";
      const state = !liveRemote
        ? `<span class="sync-label error">Offline</span>`
        : liveRemote.waitingDialog
          ? `<span class="sync-label busy" title="${esc(liveRemote.waitingDialog)}">Waiting on ${esc(dev)}</span>`
          : `<span class="workspace-state">Live</span>`;
      return `<span class="workspace-trigger">${chip(dev)}${proj}${state}</span>`;
    })() : "";
    const workspace = inProject ? this.sessionContext() : null;
    const branch = workspace ? this.contextLabel(workspace, p) : null;
    const gitStateRaw = workspace ? gitStatusText(workspace) : "";
    const gitState = gitStateRaw === "clean" || gitStateRaw === "unknown" ? "" : gitStateRaw.replace(/^(?:clean|unknown) · /, "");
    const primeSub = primeInfo
      ? primeInfo.kind === "run"
        ? `<span class="workspace-trigger">${chip("prime", "prime")}${chip(primeInfo.prime.agent)}<span class="workspace-state">Run</span></span>`
        : `<span class="workspace-trigger">${chip("prime", "prime")}${chip(primeInfo.prime.agent)}</span>`
      : "";
    const workspaceTrigger = archivedLine
      || remoteLine
      || primeSub
      || (role ? `<span class="workspace-trigger">${chip(roleName(role), "worker")}${role.project ? chip(role.project) : ""}</span>` : "")
      || (inProject && workspace?.kind === "folder" ? `<span class="workspace-trigger">${chip(p.group || p.name)}</span>`
      : inProject && workspace ? `
        <span class="workspace-trigger">
          <span class="workspace-branch">${esc(branch)}</span>${gitState ? `<span class="workspace-divider">·</span><span class="workspace-state">${esc(gitState)}</span>` : ""}
        </span>` : "");
    const subArea = workspaceTrigger ? `<div class="bar-sub">${workspaceTrigger}</div>` : "";
    const operationScope = {
      sessionId: s.sessionId || s.chatId, projectId: s.projectId,
      contextId: node?.contextId, workspacePath: node?.workspacePath,
    };
    const latestOperation = s.view === "chat" && !s.sessionPicker
      ? operationForScope(null, operationScope)
      : null;
    const rawOperation = s.view === "chat" && !s.sessionPicker
      ? activeOperations(operationScope)[0] || (latestOperation?.status === "error" ? latestOperation : null)
      : null;
    const operation = rawOperation && !(rawOperation.kind === "open-session" && rawOperation.status === "running" && transcriptLoading(rawOperation.sessionId))
      ? rawOperation
      : null;
    const operationStatus = operation?.status === "error" ? "error" : "running";
    const operationArea = operation ? `
      <div class="bar-operation-hint ${operationStatus}" role="status" aria-live="polite">
        <i class="${operation.status === "running" ? "operation-dot" : "operation-state-dot"}" aria-hidden="true"></i>
        <span>${esc(operationHint(operation))}</span>
      </div>` : "";
    const showFilesBtn = inProject && !(primeInfo && workspace?.kind === "folder");
    const filesBtn = showFilesBtn ? `
      <button class="ghost-btn" data-act="files" title="${s.filesOpen ? "Collapse file tree" : "Expand file tree"}"
        aria-pressed="${!!s.filesOpen}" aria-label="${s.filesOpen ? "Collapse file tree" : "Expand file tree"}"
        style="${s.filesOpen ? "color:var(--text)" : ""}">${icon("code")}</button>` : "";
    const sidebarOpen = mobile() ? s.drawerOpen : s.railOpen;
    const sidebarControl = mobile()
      ? `<svg width="17" height="15" viewBox="0 0 17 15" aria-hidden="true"><rect width="17" height="1.8" y="0" fill="currentColor"/><rect width="17" height="1.8" y="6.6" fill="currentColor"/><rect width="17" height="1.8" y="13.2" fill="currentColor"/></svg>`
      : icon("sidebar");
    const panelAct = primeInfo
      ? ` data-act="prime-panel" data-agent="${esc(primeInfo.prime.agent)}" role="button" tabindex="0" aria-label="${esc(`Prime details for ${primeInfo.prime.agent}`)}"`
      : inProject ? ` data-act="session-panel" role="button" tabindex="0" aria-label="${esc(`Session menu for ${title}`)}"` : "";
    const titleCaret = panelAct ? `<span class="bar-title-caret" aria-hidden="true">${icon("chevronDown")}</span>` : "";
    const canResumeArchived = archived && !!store.machine(archived.device)?.capabilities?.resume;
    const resumeBtn = canResumeArchived
      ? `<button class="btn btn-primary btn-sm header-action-btn" data-act="resume-archived">Resume on ${esc(archived.device)}</button>`
      : "";
    const canGraduateChat = !archived && !!chat && (s.remoteMachines || []).some(m => m.capabilities?.spawn);
    const item = (menuAct, label, data = "") => `<button type="button" role="menuitem" data-act="${menuAct}" ${data}>${label}</button>`;
    const close = (kind, id, device = "") => item("close-conversation", kind === "chat" ? "Close chat" : "Close session", `data-kind="${kind}" data-id="${esc(id)}" data-label="${esc(title)}" data-device="${esc(device)}"`);
    // Repository sessions have their own panel behind the title; the others get this menu.
    const menuItems = s.view !== "chat" || archived ? []
      : liveRemote ? [item("machine-details", `More on ${esc(liveRemote.device)}`, `data-device="${esc(liveRemote.device)}"`), close("remote", liveRemote.id, liveRemote.device)]
      : chat ? [canGraduateChat ? item("graduate-chat", "Continue in project…") : "", close("chat", chat.id)]
      : role && node ? [item("role-details", `About ${esc(roleName(role))}`, `data-id="${esc(role.id)}"`), close("session", node.id)]
      : [];
    const todo = this.todoTarget();
    if (todo) menuItems.unshift(item("toggle-todo", isTodo(todo.id) ? "Clear to do" : "Mark as to do"));
    const menu = menuItems.length ? this.menuHtml(title, menuItems) : "";
    const needsAttn = mobile() && (
      (s.remoteSessions || []).some(r => r.waiting || r.waitingDialog || s.unread?.[r.id]) ||
      (s.primes || []).some(p => (p.pendingApprovals || 0) > 0) ||
      (s.chats || []).some(c => s.unread?.[c.id]) ||
      Object.keys(s.unread || {}).length > 0
    );
    setHTML(this, `<header class="bar${panelAct ? " bar-session" : ""}">
      <button class="hamburger${needsAttn ? " has-attention" : ""}" data-act="sidebar-toggle" title="${sidebarOpen ? "Collapse sidebar" : "Expand sidebar"}" aria-expanded="${sidebarOpen}">${sidebarControl}</button>
      <div class="bar-main"${panelAct}><div class="bar-title"><span>${esc(title)}</span>${titleCaret}</div>${subArea}${operationArea}</div>
      ${resumeBtn}${filesBtn}${menu}
    </header>`);
  }

}

// One wording for the header and the session rows. What pi-sync says in a running session comes first: only
// "sync: up to date" reads "synced" and "sync: in use on X" reads "on X"; every other text shows as written, so a
// passing or unknown state never reads as synced. Without a live text, `standing`: the server's reading of the copy
// against the sync server ("synced", "not uploaded yet", "on <device> · <when>", "not synced").
export function syncSummary(extensionText = "", standing = "") {
  const full = String(extensionText || "");
  const detail = full.replace(/^sync:\s*/, "");
  const message = !detail ? String(standing || "")
    : /^up to date(?= · |$)/.test(detail) ? `synced${detail.slice(10)}`
    : /^in use on /.test(detail) ? detail.slice(7)
    : /^stopped on /.test(detail) ? detail : full;
  if (!message) return null;
  const tone = /^(stopped )?on /.test(message) ? "busy"
    : /offline|missing|taken over|failed|error|unavailable|rejected/i.test(detail) ? "error"
    : /syncing|catching up|connecting|reconnecting|upload pending|attaching|starting/i.test(detail) ? "loading"
    : "";
  return { tone, message, full: full || message, quiet: message === "synced" };
}

// Plain-words Git state shared by the header and the Files panel.
export function gitStatusText(status) {
  const cleanliness = status.status === "unavailable" ? "unavailable" : status.status === "unknown" || status.dirty == null ? "unknown" : status.dirty ? "dirty" : "clean";
  return [cleanliness, status.ahead ? `↑${status.ahead}` : "", status.behind ? `↓${status.behind}` : ""].filter(Boolean).join(" · ");
}

customElements.define("pi-sidebar", PiSidebar);
customElements.define("pi-header", PiHeader);
