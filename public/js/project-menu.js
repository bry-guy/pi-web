// The Project menu: everything about a project rather than one conversation —
// new and idle sessions, conversations that are not open, those from other devices, its worker, removal.
// The Chats menu is its sibling for plain chats: new chat, chats that are not open, and the chats worker.
import { api, refreshState, refreshWorkers } from "./api.js";
import { setHTML, store, toast } from "./store.js";
import { esc, groupMembers, icon, mobile, sidebarEntry, newChat, newProjectSession, selectChat, selectSession, syncSummary, workerStateLabel } from "./shell.js";
import { workerAction, workerCard } from "./workers.js";
import { gitErrorMessage, launchSetup } from "./panel-utils.js";
import { renderMarkdown } from "./markdown.js";

// A preview shows Pi's replies as plain text: rendered Markdown without its markers.
function plainText(markdown) {
  const template = document.createElement("template");
  template.innerHTML = renderMarkdown(markdown).replace(/<br\s*\/?>/g, "\n");
  return template.content.textContent.trim();
}

export function openProjectMenu(projectId) {
  store.set({ projectMenu: { projectId }, sessionPicker: null, drawerOpen: false });
}

export function openChatsMenu() {
  store.set({ projectMenu: { chats: true }, sessionPicker: null, drawerOpen: false });
}

// Where a session here stands with sync, in the header's words: what pi-sync reports while it runs, else the sync server's list.
const syncOf = n => syncSummary(store.state.extensionStatuses?.[n.id]?.["pi-sync"], n.sync)?.message || "";
// Sessions pi-projects' role_agent started: its "<role>: <task>" name, or the role prompt as title before names existed.
// shortcut: matched by title since pi-sync records no role marker; a run renamed by hand counts as yours.
const isRoleRun = title => /^(?:You are running as role |Foreground Role Agent Mode$|[a-z0-9]+(?:-[a-z0-9]+)+: )/.test(title || "");
const shortSha = sha => (sha ? String(sha).slice(0, 8) : "");
// A closed conversation's hint: its age and sync words; words naming a device carry that device's newer age.
const closedHint = item => /^on /.test(item.sync || "") ? item.sync : [item.when, item.sync].filter(Boolean).join(" · ");
// Other devices' conversations without those `entry`'s closed list already shows (the server lists closed ones too).
const elsewhere = (synced, entry) => {
  const shown = new Set((entry?.closed || []).map(item => item.id));
  return (synced || []).filter(item => !shown.has(item.sessionId));
};

/** True when every word of `filter` appears in one of `labels`, ignoring case. */
export function sessionMatches(labels, filter) {
  const text = labels.filter(Boolean).join("\n").toLowerCase();
  return String(filter || "").toLowerCase().split(/\s+/).filter(Boolean).every(word => text.includes(word));
}

// The Sessions list gets a filter box above this many sessions.
const FILTER_ABOVE = 8;

// workspaced's worker for plain chats.
const CHATS_WORKER = "chats";

class PiProjectMenu extends HTMLElement {
  connectedCallback() {
    this.unsub = store.subscribe(w => { if (w === "state") this.render(); });
    this.addEventListener("click", e => void this.onClick(e));
    this.addEventListener("input", e => {
      if (e.target.matches(".session-filter")) { this.menu().filter = e.target.value; this.render(); }
    });
    this.addEventListener("toggle", e => {
      if (!this.menu()) return;
      if (e.target.matches?.("[data-role-runs]")) this.menu().roleRunsOpen = e.target.open;
      else if (e.target.matches?.("[data-project-repos]")) this.menu().reposOpen = e.target.open;
      else if (e.target.matches?.("[data-project-worker]")) this.menu().workerOpen = e.target.open;
    }, true);
    this.addEventListener("keydown", e => {
      // Esc clears a filter first; an empty one lets Esc close the menu as before.
      if (e.key === "Escape" && e.target.matches(".session-filter") && e.target.value) { e.preventDefault(); this.menu().filter = ""; this.render(); }
    });
    this.render();
  }

  disconnectedCallback() { this.unsub?.(); }
  menu() { return store.state.projectMenu; }
  project() { return store.state.projects.find(project => project.id === this.menu()?.projectId) || null; }
  /** A pi project: its name and repositories (web projects sharing a group), or null. */
  group() {
    const id = this.menu()?.projectId;
    if (!id?.startsWith("group:")) return null;
    const entry = sidebarEntry(id);
    if (!entry) return null;
    // Members are web project entries: the project folder (kind "folder") and one per repository.
    const all = groupMembers(id);
    return { name: id.slice(6), members: all.filter(m => m.kind !== "folder"), folder: all.find(m => m.kind === "folder") || null, workspace: entry.workspace || null };
  }

  /**
   * A pi project known only from other devices gets its worker here; the worker copies the project
   * from the state repo. Resolves once web lists the project's folder, where its own sessions open.
   */
  async ensureOnWeb(group) {
    if (!group.workspace) {
      await api.newProject({ project: group.name });
      await refreshState();
    }
    const deadline = Date.now() + 60_000;
    let current = this.group() || group;
    while (!current.folder && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 2_000));
      await refreshState().catch(() => undefined);
      current = this.group() || current;
    }
    if (!current.folder) throw new Error(`${group.name} is still starting on the web. Try again in a moment.`);
    return current;
  }
  close() { store.set({ projectMenu: null }); }
  fail(message) { const menu = this.menu(); if (menu) { menu.error = message; this.render(); } }

  /** Conversations from other devices for this repository, listed once per opening. */
  loadSynced(menu) {
    if (menu.synced !== undefined) return;
    menu.synced = null;
    api.syncedSessions(menu.projectId)
      .then(result => { menu.synced = result.sessions || []; })
      .catch(() => { menu.synced = []; })
      .finally(() => { if (this.menu() === menu) this.render(); });
  }

  /** Loads a conversation preview once: a closed conversation's transcript, or a shared one from the sync server. */
  loadPreview(menu, key, projectId = menu.projectId) {
    const previews = menu.previews ||= {};
    if (previews[key]) return;
    previews[key] = { loading: true };
    const [kind, id] = [key.slice(0, key.indexOf(":")), key.slice(key.indexOf(":") + 1)];
    const viaWeb = store.state.piProjectsSyncedRoute && this.group();
    const request = kind === "closed" ? api.transcript(id) : viaWeb ? api.piProjectSyncedPreview(id) : api.syncedPreview(projectId, id);
    request
      .then(result => { previews[key] = { records: (result.records || []).filter(record => ["user", "assistant"].includes(record.role) && record.text) }; })
      .catch(err => { previews[key] = { error: err.message || err.error || "The conversation could not be loaded." }; })
      .finally(() => { if (this.menu() === menu) this.render(); });
  }

  /**
   * Opening a closed conversation puts it back on the sidebar. A copy detached by an earlier build that could not
   * be shared again is not opened: it may lack what the sync server has, and typing into it would fork the conversation.
   */
  openClosed(id, select) {
    return this.run("Opening conversation…", async () => {
      const result = await api.restore(id);
      await refreshState().catch(() => undefined);
      if (result.syncError) throw new Error(result.syncError);
      this.close();
      select();
    });
  }

  async run(label, work) {
    const menu = this.menu();
    if (!menu || menu.busy) return;
    menu.busy = label; menu.error = null; this.render();
    try { await work(); } catch (err) { this.fail(err.detail || gitErrorMessage(err)); } finally {
      if (this.menu() === menu) { menu.busy = null; this.render(); }
    }
  }

  async onClick(e) {
    if (e.target.closest("[data-act='clear-filter']")) { this.menu().filter = ""; this.render(); this.querySelector(".session-filter")?.focus(); return; }
    if (this.menu()?.chats) return this.onChatsClick(e);
    if (this.group()) return this.onGroupClick(e);
    const project = this.project();
    if (!project) return;
    if (e.target.matches(".session-picker-scrim") || e.target.closest("[data-act='close-project-menu']")) { this.close(); return; }
    const t = e.target.closest("[data-act]");
    const act = t?.dataset.act;
    if (act === "new-session") { this.close(); await newProjectSession(project.id); return; }
    if (act === "end-idle") {
      await this.run("Closing idle sessions…", async () => {
        const { ended } = await api.endIdle(project.id);
        toast(ended.length ? `Closed ${ended.length} idle session${ended.length === 1 ? "" : "s"}.` : "No idle sessions to close.");
        await refreshState();
      });
      return;
    }
    if (act === "toggle-preview") {
      const menu = this.menu();
      menu.preview = menu.preview === t.dataset.key ? null : t.dataset.key;
      if (menu.preview) this.loadPreview(menu, menu.preview);
      this.render();
      return;
    }
    if (act === "open-closed") { await this.openClosed(t.dataset.id, () => selectSession(project.id, t.dataset.id)); return; }
    if (act === "open-synced") {
      await this.run("Opening conversation…", async () => {
        const primary = project.defaultBranch || project.primaryBranch || "main";
        const result = await api.newProjectSession(project.id, { mode: "synced", syncSessionId: t.dataset.syncId, branch: t.dataset.branch || primary, baseBranch: primary });
        this.close();
        store.state.openTree[project.id] = true;
        await refreshState().catch(() => undefined);
        selectSession(project.id, result.id);
        launchSetup(result.id, result);
      });
      return;
    }
    if (act === "remove-project") {
      this.close();
      store.set({ confirm: { type: "removeProject", id: project.id, projectId: project.id, name: project.name, workspace: project.workspace || null, purge: false, error: null } });
      return;
    }
    const worker = e.target.closest("[data-act$='-worker']");
    if (worker) {
      // Confirmations sit below this menu; close it so the dialog is visible.
      if (["restart-worker", "reset-worker"].includes(worker.dataset.act)) this.close();
      await workerAction(worker.dataset.act, worker.dataset.name, worker.dataset.pinned === "1", (message, kind) => kind === "error" ? this.fail(message) : toast(message));
    }
  }

  async onGroupClick(e) {
    const group = this.group();
    const menu = this.menu();
    if (e.target.matches(".session-picker-scrim")) { this.close(); return; }
    if (e.target.closest("[data-act='close-project-menu']")) {
      // Back from a repository's view returns to its project.
      if (menu.repo) { menu.repo = null; menu.preview = null; menu.filter = ""; this.render(); } else this.close();
      return;
    }
    const t = e.target.closest("[data-act]");
    const act = t?.dataset.act;
    const member = id => group.members.find(m => m.id === id) || group.members[0];
    if (act === "open-repo") { menu.repo = t.dataset.id; menu.preview = null; menu.filter = ""; this.render(); return; }
    // Repository sessions start in the repository, on its default branch.
    if (act === "new-repo-session") { this.close(); await newProjectSession(t.dataset.id); return; }
    if (act === "new-session") {
      // Project sessions start in the project folder.
      await this.run("Starting session…", async () => {
        const ready = await this.ensureOnWeb(group);
        this.close();
        await newProjectSession(ready.folder.id);
      });
      return;
    }
    if (act === "add-repo") { this.close(); store.set({ repoPickerOpen: true, repoPickerGroup: group.name }); return; }
    if (act === "remove-repo") {
      const repo = member(t.dataset.id);
      await this.run(`Removing ${repo.name}…`, async () => {
        await api.removeProject(repo.id);
        if (menu.repo === repo.id) menu.repo = null;
        toast(`Removed ${repo.name} from ${group.name}. Its checkout stays on disk.`);
        await refreshState();
      });
      return;
    }
    if (act === "open-session") { this.close(); selectSession(t.dataset.pid, t.dataset.id); return; }
    if (act === "toggle-preview") {
      const menu = this.menu();
      menu.preview = menu.preview === t.dataset.key ? null : t.dataset.key;
      if (menu.preview) this.loadPreview(menu, menu.preview, (group.folder || group.members[0])?.id || null);
      this.render();
      return;
    }
    if (act === "open-closed") { await this.openClosed(t.dataset.id, () => selectSession(t.dataset.pid, t.dataset.id)); return; }
    if (act === "open-synced") {
      await this.run("Opening conversation…", async () => {
        const repo = t.dataset.repo && group.members.find(m => m.id === t.dataset.repo);
        // Repository sessions open in that repository, on their branch; project sessions in the project folder.
        const target = repo || (await this.ensureOnWeb(group)).folder;
        const primary = repo && (repo.defaultBranch || repo.primaryBranch || "main");
        const result = await api.newProjectSession(target.id, repo
          ? { mode: "synced", syncSessionId: t.dataset.syncId, branch: t.dataset.branch || primary, baseBranch: primary }
          : { mode: "synced", syncSessionId: t.dataset.syncId });
        this.close();
        store.state.openTree[`group:${group.name}`] = true;
        await refreshState().catch(() => undefined);
        selectSession(target.id, result.id);
        launchSetup(result.id, result);
      });
      return;
    }
    if (act === "remove-project") {
      this.close();
      const first = group.members[0];
      store.set({ confirm: { type: "removeProject", id: first?.id || group.name, projectId: first?.id || null, name: group.name, workspace: first?.workspace || group.workspace || null, purge: false, error: null } });
      return;
    }
    const worker = e.target.closest("[data-act$='-worker']");
    if (worker) {
      if (["restart-worker", "reset-worker"].includes(worker.dataset.act)) this.close();
      await workerAction(worker.dataset.act, worker.dataset.name, worker.dataset.pinned === "1", (message, kind) => kind === "error" ? this.fail(message) : toast(message));
    }
  }

  renderGroup(menu, group) {
    const first = group.folder || group.members[0] || { id: null, workspace: group.workspace };
    // Other devices' conversations: from web itself behind workspaced (no worker needed), else this server.
    const viaWeb = store.state.piProjectsSyncedRoute;
    if (menu.synced === undefined && !viaWeb && !first.id) menu.synced = [];
    if (menu.synced === undefined) {
      menu.synced = null;
      (viaWeb ? api.piProjectSynced(group.name) : api.syncedSessions(first.id))
        .then(result => { menu.synced = result.sessions || []; })
        .catch(() => { menu.synced = []; })
        .finally(() => { if (this.menu() === menu) this.render(); });
    }
    // A project only other devices have used gets its worker on open, the way a sleeping one wakes.
    if (viaWeb && !group.workspace && !menu.starting) {
      menu.starting = true;
      this.ensureOnWeb(group)
        .catch(error => { menu.error = `Could not start ${group.name}: ${error.message || error}`; })
        .finally(() => { if (this.menu() === menu) this.render(); });
    }
    if (first.workspace && !menu.workersLoaded) { menu.workersLoaded = true; void refreshWorkers(); }
    const repo = menu.repo && group.members.find(m => m.id === menu.repo);
    if (repo) { this.renderRepo(menu, group, repo); return; }
    const busy = !!menu.busy;
    const row = (title, hint, button) => `<div class="panel-row"><div class="panel-row-text"><strong>${esc(title)}</strong><small>${esc(hint)}</small></div>${button}</div>`;

    const flat = [];
    const walk = (nodes, pid) => { for (const n of nodes || []) { if (!n.draft && n.agentKind !== "run") flat.push({ ...n, pid }); walk(n.children, pid); } };
    if (group.folder) walk(group.folder.sessions, group.folder.id);
    for (const item of elsewhere(menu.synced, group.folder)) if (!item.repo) flat.push(this.syncedNode(item));
    const sessions = this.sessionsSection(menu, flat, n => n.synced ? [n.where, n.when] : [n.when, syncOf(n)]);
    const closedSection = this.closedSection(menu, group.folder?.closed, group.folder?.id);

    const repoRows = group.members.map(m => {
      const worktrees = (m.contexts || []).filter(c => c.kind === "worktree" && c.branch).map(c => c.branch);
      const hint = [m.branch || m.defaultBranch, worktrees.length ? `${worktrees.length} worktree${worktrees.length === 1 ? "" : "s"}` : ""].filter(Boolean).join(" · ");
      const sync = (m.checkoutSync || []).map(item => item.message
        ? `<small class="checkout-desynced" title="${esc(item.message)}">⚠ ${esc(item.where)} desynced</small>`
        : `<small>${esc(item.where)}: not synced</small>`).join("");
      const count = this.repoSessions(menu, m).length;
      return `<div class="repo-entry"><button type="button" class="repo-entry-head" data-act="open-repo" data-id="${esc(m.id)}">
        <span class="history-main"><strong>${esc(m.name)}</strong><small>${esc(hint)}</small>${sync}</span>
        <span class="history-status">${count ? `<span class="count-pill">${count}</span>` : ""}<span class="row-chev" aria-hidden="true">${icon("chevronRight")}</span></span>
      </button></div>`;
    }).join("");
    const reposList = group.members.length
      ? `<div class="repo-list">${repoRows}</div>`
      : `<div class="session-history-empty">${group.workspace ? "No repositories yet." : "Starting this project…"}</div>`;
    const addRepoBtn = `<button type="button" class="sec-head-action" data-act="add-repo" ${busy ? "disabled" : ""}>${icon("plus")}<span>Add repo</span></button>`;
    const repos = group.members.length > 6
      ? `<details class="panel-disclosure" data-project-repos ${menu.reposOpen ? "open" : ""}>
          <summary><span>Repositories</span><span class="disclosure-right"><span class="disclosure-meta">${group.members.length}</span><span class="bh-caret" aria-hidden="true">${icon("chevronRight")}</span></span></summary>
          <div class="panel-disclosure-body"><div class="panel-disclosure-actions">${addRepoBtn}</div>${reposList}</div>
        </details>`
      : `<section class="session-history"><div class="session-context-heading session-history-heading"><span>Repositories</span>${addRepoBtn}</div>${reposList}</section>`;

    const worker = first.workspace && (store.state.workers?.workspaces || []).find(item => item.name === first.workspace);
    const workerState = worker ? workerStateLabel(worker.state) : first.workspaceState ? workerStateLabel(first.workspaceState) : null;
    const workerSection = !first.workspace ? "" : `<details class="panel-disclosure" data-project-worker ${menu.workerOpen ? "open" : ""}>
      <summary><span>Worker</span><span class="disclosure-right"><span class="disclosure-meta">${esc(workerState || "details")}</span><span class="bh-caret" aria-hidden="true">${icon("chevronRight")}</span></span></summary>
      <div class="panel-disclosure-body">${worker
        ? workerCard(worker, store.state.workers.usageAvailable, { canDelete: false })
        : `<div class="session-history-empty">${esc(store.state.workersError || "Loading worker…")}</div>`}</div>
    </details>`;
    const dangerSection = first.workspace ? `<section class="session-danger-row">${row("Remove project", "Deletes worker; disk kept unless purged.", `<button class="btn btn-caution" data-act="remove-project" ${busy ? "disabled" : ""}>Remove…</button>`)}</section>` : "";

    const progress = busy ? `<div class="session-picker-progress" role="status"><span class="loading-spinner" aria-hidden="true"></span><span>${esc(menu.busy)}</span></div>` : "";
    const error = menu.error ? `<div class="session-picker-error">${esc(menu.error)}</div>` : "";
    const headAction = `<button class="btn btn-primary" data-act="new-session" ${busy ? "disabled" : ""}>New session</button>`;
    this.frame("Project", group.name, `${progress}${error}${sessions}${closedSection}${repos}${workerSection}${dangerSection}`, headAction);
  }

  syncedNode(item) {
    return { synced: item.sessionId, title: item.title || "Untitled conversation", branch: item.branch, commit: item.commit, when: item.when, updatedAt: item.updatedAt, where: `on ${item.leaseHolder || item.device || "another device"}` };
  }

  /** A repository's sessions here plus its other-device ones (pi-sync's listing names the repository). */
  repoSessions(menu, repo) {
    const flat = [];
    const walk = nodes => { for (const n of nodes || []) { if (!n.draft && n.agentKind !== "run") flat.push({ ...n, pid: repo.id }); walk(n.children); } };
    walk(repo.sessions);
    for (const item of elsewhere(menu.synced, repo)) if (item.repo === repo.name) flat.push({ ...this.syncedNode(item), repoId: repo.id });
    return flat;
  }

  /** Conversations that are not open, newest first, each with its age and sync words. A row previews; Open under the preview puts it back on the sidebar. */
  closedSection(menu, closed, pid = null) {
    if (!closed?.length) return "";
    return `<section class="session-history"><div class="session-context-heading session-history-heading"><span>Not open</span><span>${closed.length}</span></div>
      <div class="history-list">${closed.map(item => this.listRow(menu, `closed:${item.id}`, item.title, closedHint(item), `data-act="open-closed" data-id="${esc(item.id)}"${pid ? ` data-pid="${esc(pid)}"` : ""}`)).join("")}</div></section>`;
  }

  /** A newest-first session list; `meta(n)` is each row's hint. */
  sessionsSection(menu, flat, meta) {
    flat.sort((a, b) => String(b.activityAt || b.updatedAt || "").localeCompare(String(a.activityAt || a.updatedAt || "")));
    const head = n => n.synced
      ? `data-act="open-synced" data-sync-id="${esc(n.synced)}" data-branch="${esc(n.branch || "")}" data-repo="${esc(n.repoId || "")}"`
      : `data-act="open-session" data-id="${esc(n.id)}" data-pid="${esc(n.pid)}"`;
    const total = flat.length;
    const filter = total > FILTER_ABOVE ? (menu.filter || "").trim() : "";
    // Match what the row shows: its title, device and branch (when the hint lists them).
    const shown = filter ? flat.filter(n => sessionMatches([n.title, ...meta(n).filter(v => v && (v === n.where || v === n.branch))], filter)) : flat;
    const search = total > FILTER_ABOVE ? `<div class="rail-search-wrap session-filter-wrap">${icon("search")}<input class="rail-search session-filter" type="search" placeholder="Filter sessions" aria-label="Filter sessions" value="${esc(menu.filter || "")}"><button class="rail-search-clear" data-act="clear-filter" title="Clear filter" aria-label="Clear filter" ${menu.filter ? "" : "hidden"}>${icon("close")}</button></div>` : "";
    const empty = total ? "No sessions match the filter." : menu.synced === null ? "Loading sessions…" : "No sessions yet.";
    const entries = list => list.map(n => `<div class="history-entry"><button type="button" class="history-entry-head" ${head(n)}><span class="history-main"><strong>${esc(n.title)}</strong><small>${esc(meta(n).filter(Boolean).join(" · "))}</small></span><span class="history-status"><span class="row-chev" aria-hidden="true">${icon("chevronRight")}</span></span></button></div>`).join("");
    const runs = shown.filter(n => isRoleRun(n.title));
    const mine = shown.filter(n => !isRoleRun(n.title));
    const runGroup = runs.length
      ? `<details class="role-runs" data-role-runs ${menu.roleRunsOpen ? "open" : ""}><summary>Role runs <span>${runs.length}</span></summary><div class="history-list">${entries(runs)}</div></details>` : "";
    return `<section class="session-history"><div class="session-context-heading session-history-heading"><span>Sessions</span><span>${filter ? `${shown.length} / ${total}` : total}</span></div>${search}
      ${shown.length ? `${mine.length ? `<div class="history-list">${entries(mine)}</div>` : ""}${runGroup}`
        : `<div class="session-history-empty">${empty}</div>`}</section>`;
  }

  renderRepo(menu, group, repo) {
    const busy = !!menu.busy;
    const row = (title, hint, button) => `<div class="panel-row"><div class="panel-row-text"><strong>${esc(title)}</strong><small>${esc(hint)}</small></div>${button}</div>`;
    const headOf = n => (repo.contexts || []).find(c => c.id === n.contextId || c.path === n.workspacePath)?.head;
    const sessions = this.sessionsSection(menu, this.repoSessions(menu, repo), n => n.synced
      ? [n.branch, shortSha(n.commit), n.where, n.when]
      : [n.branch, shortSha(headOf(n)), n.when, syncOf(n)]);
    const closedSection = this.closedSection(menu, repo.closed, repo.id);
    const dangerSection = `<section class="session-danger-row">${row("Remove repository", "Removes from this project; checkout stays on disk.", `<button class="btn btn-caution" data-act="remove-repo" data-id="${esc(repo.id)}" ${busy ? "disabled" : ""}>Remove</button>`)}</section>`;
    const progress = busy ? `<div class="session-picker-progress" role="status"><span class="loading-spinner" aria-hidden="true"></span><span>${esc(menu.busy)}</span></div>` : "";
    const error = menu.error ? `<div class="session-picker-error">${esc(menu.error)}</div>` : "";
    const headAction = `<button class="btn btn-primary" data-act="new-repo-session" data-id="${esc(repo.id)}" ${busy ? "disabled" : ""}>New session</button>`;
    this.frame("Repository", `${group.name} · ${repo.name}`, `${progress}${error}${sessions}${closedSection}${dangerSection}`, headAction);
  }

  /** The last few messages of a previewed conversation, then its Open button. */
  previewBody(preview, openAttrs, busy) {
    const SHOWN = 12;
    let content;
    if (!preview || preview.loading) content = `<div class="convo-preview-note">Loading conversation…</div>`;
    else if (preview.error) content = `<div class="convo-preview-note">${esc(preview.error)}</div>`;
    else if (!preview.records.length) content = `<div class="convo-preview-note">No messages.</div>`;
    else {
      const hidden = preview.records.length - SHOWN;
      content = `${hidden > 0 ? `<div class="convo-preview-note">${hidden} earlier message${hidden === 1 ? "" : "s"}</div>` : ""}${preview.records.slice(-SHOWN).map(record => {
        const plain = record.role === "user" ? record.text : plainText(record.text);
        const text = plain.length > 600 ? `${plain.slice(0, 600)}…` : plain;
        return `<div class="convo-preview-msg ${record.role}"><span>${record.role === "user" ? "You" : "Pi"}</span><p>${esc(text)}</p></div>`;
      }).join("")}`;
    }
    return `<div class="convo-preview"><div class="convo-preview-scroll">${content}</div><div class="convo-preview-actions"><button class="btn btn-primary" ${openAttrs} ${busy ? "disabled" : ""}>Open</button></div></div>`;
  }

  async onChatsClick(e) {
    if (e.target.matches(".session-picker-scrim") || e.target.closest("[data-act='close-project-menu']")) { this.close(); return; }
    const t = e.target.closest("[data-act]");
    const act = t?.dataset.act;
    if (act === "new-chat") {
      this.close();
      await newChat().catch(err => store.setError(`Could not create chat: ${err.message || err}`));
      return;
    }
    if (act === "toggle-preview") {
      const menu = this.menu();
      menu.preview = menu.preview === t.dataset.key ? null : t.dataset.key;
      if (menu.preview) this.loadPreview(menu, menu.preview);
      this.render();
      return;
    }
    if (act === "open-closed") { await this.openClosed(t.dataset.id, () => selectChat(t.dataset.id)); return; }
    const worker = e.target.closest("[data-act$='-worker']");
    if (worker) {
      if (["restart-worker", "reset-worker"].includes(worker.dataset.act)) this.close();
      await workerAction(worker.dataset.act, worker.dataset.name, worker.dataset.pinned === "1", (message, kind) => kind === "error" ? this.fail(message) : toast(message));
    }
  }

  frame(title, subtitle, body, headAction = "") {
    const head = `<button class="ghost-btn session-picker-back" data-act="close-project-menu" aria-label="Back" title="Back">${icon("chevronLeft")}</button><div class="panel-head-title"><div class="modal-title">${esc(title)}</div>${subtitle ? `<div class="session-picker-subtitle">${esc(subtitle)}</div>` : ""}</div>${headAction ? `<div class="panel-head-actions">${headAction}</div>` : ""}`;
    if (!this.querySelector(".session-picker")) {
      this.innerHTML = `<div class="session-picker-scrim"><section class="session-picker" role="dialog" aria-modal="true" aria-label="${esc(title)}"><div class="session-picker-head"></div><div class="session-picker-body"></div></section></div>`;
      this.__html = null;
    }
    const scroller = this.querySelector(".session-picker-body");
    const top = scroller.scrollTop;
    // Re-rendering replaces the filter box; keep typing in it uninterrupted.
    const typing = document.activeElement?.matches(".session-filter") ? document.activeElement : null;
    const caret = typing && [typing.selectionStart, typing.selectionEnd];
    setHTML(this.querySelector(".session-picker-head"), head);
    setHTML(scroller, body);
    scroller.scrollTop = top;
    const filter = scroller.querySelector(".session-filter");
    const menu = this.menu();
    if (filter && typing && !typing.isConnected) { filter.focus(); filter.setSelectionRange(...caret); }
    // Focus it once per opening on desktop (on phones it would pop the keyboard), unless something in the menu has focus.
    else if (filter && menu && !menu.filterFocused && !mobile() && !this.contains(document.activeElement)) { menu.filterFocused = true; filter.focus(); }
  }

  listRow(menu, key, title, sub, openAttrs) {
    const open = menu.preview === key;
    const preview = open ? this.previewBody(menu.previews?.[key], openAttrs, !!menu.busy) : "";
    return `<div class="history-entry"><button type="button" class="history-entry-head" data-act="toggle-preview" data-key="${esc(key)}" aria-expanded="${open}"><span class="history-main"><strong>${esc(title)}</strong><small>${esc(sub)}</small></span><span class="history-status"><span class="bh-caret" aria-hidden="true">${icon("chevronRight")}</span></span></button>${preview}</div>`;
  }

  renderChats(menu) {
    const workers = store.state.workers;
    if (!menu.workersLoaded) { menu.workersLoaded = true; void refreshWorkers(); }
    const closedSection = this.closedSection(menu, store.state.endedChats)
      || `<section class="session-history"><div class="session-context-heading session-history-heading"><span>Not open</span><span>0</span></div>
        <div class="session-history-empty">No closed chats.</div></section>`;
    const worker = (workers?.workspaces || []).find(item => item.name === CHATS_WORKER);
    const workerState = worker ? workerStateLabel(worker.state) : null;
    const workerSection = !workers && !store.state.workersError ? "" : `<details class="panel-disclosure chats-worker" data-project-worker ${menu.workerOpen ? "open" : ""}>
      <summary><span>Worker</span><span class="disclosure-right"><span class="disclosure-meta">${esc(workerState || "details")}</span><span class="bh-caret" aria-hidden="true">${icon("chevronRight")}</span></span></summary>
      <div class="panel-disclosure-body">${worker
        ? workerCard(worker, workers.usageAvailable, { canDelete: false })
        : `<div class="session-history-empty">${esc(store.state.workersError || "Starts with the first chat.")}</div>`}</div>
    </details>`;
    const error = menu.error ? `<div class="session-picker-error">${esc(menu.error)}</div>` : "";
    const headAction = `<button class="btn btn-primary" data-act="new-chat">New chat</button>`;
    this.frame("Chats", "Conversations without a repository", `${error}${closedSection}${workerSection}`, headAction);
  }

  render() {
    const menu = this.menu();
    if (menu?.chats) { this.renderChats(menu); return; }
    const group = menu ? this.group() : null;
    if (group) { this.renderGroup(menu, group); return; }
    const project = menu ? this.project() : null;
    if (!menu || !project) { setHTML(this, ""); return; }
    this.loadSynced(menu);
    if (project.workspace && !menu.workersLoaded) { menu.workersLoaded = true; void refreshWorkers(); }
    const busy = !!menu.busy;
    const primary = project.defaultBranch || project.primaryBranch || "main";
    const row = (title, hint, button) => `<div class="panel-row"><div class="panel-row-text"><strong>${esc(title)}</strong><small>${esc(hint)}</small></div>${button}</div>`;
    // Like History: a row expands to preview the conversation; Open sits under the preview.
    const listRow = (...args) => this.listRow(menu, ...args);

    const projectSection = `<section class="session-picker-actions" aria-label="Project">
      <div class="panel-rows">
        ${row("Close idle sessions", "Closes sessions idle for a day. Running turns stay untouched.", `<button class="btn btn-secondary" data-act="end-idle" ${busy ? "disabled" : ""}>Close idle</button>`)}
      </div></section>`;

    const closedSection = this.closedSection(menu, project.closed);

    const synced = elsewhere(menu.synced, project);
    const syncedSection = synced.length ? `<section class="session-history"><div class="session-context-heading session-history-heading"><span>From other devices</span><span>${synced.length}</span></div>
      <div class="history-list">${synced.map(item => listRow(`synced:${item.sessionId}`, item.title || "Untitled conversation", `${item.branch || primary}${item.leaseHolder ? ` · running on ${item.leaseHolder}` : ""}`, `data-act="open-synced" data-sync-id="${esc(item.sessionId)}" data-branch="${esc(item.branch || "")}"`)).join("")}</div></section>` : "";

    const worker = project.workspace && (store.state.workers?.workspaces || []).find(item => item.name === project.workspace);
    const workerState = worker ? workerStateLabel(worker.state) : project.workspaceState ? workerStateLabel(project.workspaceState) : null;
    const workerSection = !project.workspace ? "" : `<details class="panel-disclosure" data-project-worker ${menu.workerOpen ? "open" : ""}>
      <summary><span>Worker</span><span class="disclosure-right"><span class="disclosure-meta">${esc(workerState || "details")}</span><span class="bh-caret" aria-hidden="true">${icon("chevronRight")}</span></span></summary>
      <div class="panel-disclosure-body">${worker
        ? workerCard(worker, store.state.workers.usageAvailable, { canDelete: false })
        : `<div class="session-history-empty">${esc(store.state.workersError || "Loading worker…")}</div>`}</div>
    </details>`;

    const removeHint = project.workspace
      ? "Deletes worker; disk kept unless purged."
      : "Closes sessions; checkout on disk stays untouched.";
    const dangerSection = `<section class="session-danger-row">${row("Remove project", removeHint, `<button class="btn btn-caution" data-act="remove-project" ${busy ? "disabled" : ""}>Remove…</button>`)}</section>`;

    const progress = busy ? `<div class="session-picker-progress" role="status"><span class="loading-spinner" aria-hidden="true"></span><span>${esc(menu.busy)}</span></div>` : "";
    const error = menu.error ? `<div class="session-picker-error">${esc(menu.error)}</div>` : "";
    const headAction = `<button class="btn btn-primary" data-act="new-session" ${busy ? "disabled" : ""}>New session</button>`;
    this.frame("Project", project.name, `${progress}${error}${closedSection}${syncedSection}${projectSection}${workerSection}${dangerSection}`, headAction);
  }
}

customElements.define("pi-project-menu", PiProjectMenu);
