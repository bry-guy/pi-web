// A conversation has no lifecycle: closing one only takes it off the sidebar, and
// opening it puts it back. Worktrees and branches are never touched by either.
import path from "node:path";
import { loadBindings, loadClosed, loadConfig, saveClosed } from "./config.js";
import { sessionsUsingWorkspaceAsync } from "./domain.js";
import * as ws from "./workspaces.js";


export function findProjectByWorkspace(wsPath) {
  const bindings = loadBindings();
  for (const p of loadConfig().projects) {
    const contexts = ws.listContexts(p.repoPath);
    const discovered = contexts.some(context => path.resolve(context.path) === path.resolve(wsPath));
    const retained = Object.values(bindings).some(binding => binding?.projectId === p.id && binding.workspacePath && path.resolve(binding.workspacePath) === path.resolve(wsPath));
    if (discovered || retained) {
      return { project: p, contexts, worktrees: Object.fromEntries(contexts.filter(context => context.branch).map(context => [context.branch, context.path])) };
    }
  }
  return null;
}

export async function findProjectByWorkspaceAsync(wsPath) {
  const bindings = loadBindings();
  for (const p of loadConfig().projects) {
    const contexts = await ws.listContextsAsync(p.repoPath);
    const discovered = contexts.some(context => path.resolve(context.path) === path.resolve(wsPath));
    const retained = Object.values(bindings).some(binding => binding?.projectId === p.id && binding.workspacePath && path.resolve(binding.workspacePath) === path.resolve(wsPath));
    if (discovered || retained) {
      return { project: p, contexts, worktrees: Object.fromEntries(contexts.filter(context => context.branch).map(context => [context.branch, context.path])) };
    }
  }
  return null;
}

function descendantsOf(sup, sessionId) {
  if (typeof sup?.allSessions !== "function") return [];
  return Promise.resolve(sup.allSessions()).then(sessions => {
    const children = new Map();
    for (const session of sessions || []) {
      if (!session?.id || !session.parentSessionId) continue;
      const siblings = children.get(session.parentSessionId) || [];
      siblings.push(session.id);
      children.set(session.parentSessionId, siblings);
    }
    const seen = new Set([sessionId]);
    const queue = [sessionId];
    const descendants = [];
    while (queue.length) {
      for (const child of children.get(queue.shift()) || []) {
        if (seen.has(child)) continue;
        seen.add(child);
        descendants.push(child);
        queue.push(child);
      }
    }
    return descendants;
  });
}

// Close a conversation and its forks: stop a running turn, let go of it here, and take it off the sidebar.
// Unloading shuts its extensions down, so pi-sync uploads what is left, releases its lease and stops polling.
// Nothing is written into the conversation: it stays shared, and opens again like any other.
export async function closeSession(sup, hub, sessionId, { report = null } = {}) {
  const sessionIds = [sessionId, ...(await descendantsOf(sup, sessionId))];
  report?.({ type: "phase", phase: "closed-read", message: "Reading the list of closed conversations." });
  // Read first: a corrupt list fails before anything is stopped.
  loadClosed();
  // Messages queued behind a turn live only in the loaded session, and a stopped turn does not send them.
  // Unloading would drop them, so they are sent or cleared first.
  if (sessionIds.some(id => { const queue = sup.queue?.(id); return queue?.steering?.length || queue?.followUp?.length; })) throw failure("session_queued");
  for (const id of sessionIds) {
    if (sup.isStreaming?.(id)) {
      report?.({ type: "phase", phase: "stop", message: `Stopping the running turn in ${id}.` });
      await sup.stop(id).catch(() => undefined);
    }
    // A failed unload must not keep it on the sidebar; the warning is in the operation log.
    await sup.unload?.(id).catch(error => report?.({ type: "warning", phase: "unload", message: `Could not unload ${id}: ${error.message || error}` }));
  }
  report?.({ type: "phase", phase: "closed-write", message: "Writing the list of closed conversations." });
  // Read again and write with nothing awaited between: a close running beside this one keeps its ids.
  const closed = loadClosed();
  for (const id of sessionIds) closed.add(id);
  saveClosed(closed);
  report?.({ type: "phase", phase: "session-event", message: "Emitting the session-closed event." });
  for (const id of sessionIds) hub.emit(id, "session_closed", { sessionId: id });
  return { closed: true };
}

// After a close: a worktree that no open session uses any more, is clean and is merged into
// main can be deleted. Returns what the client needs to offer that, or null.
export async function cleanupCandidate(sup, workspacePath) {
  if (!workspacePath) return null;
  const found = await findProjectByWorkspaceAsync(workspacePath);
  if (!found || path.resolve(workspacePath) === path.resolve(found.project.repoPath)) return null;
  const context = found.contexts.find(item => path.resolve(item.path) === path.resolve(workspacePath));
  const primaryBranch = await ws.defaultBranchAsync(found.project.repoPath);
  if (!context?.branch || context.branch === primaryBranch) return null;
  if ((await sessionsUsingWorkspaceAsync(found.project, workspacePath, sup)).length) return null;
  const status = await ws.contextStatusAsync({ repoPath: found.project.repoPath, workspacePath, primaryBranch });
  if (status.dirty !== false) return null;
  if (!await ws.branchMergedAsync(found.project.repoPath, context.branch, primaryBranch)) return null;
  return { projectId: found.project.id, branch: context.branch, primaryBranch };
}

// Opens a closed conversation: it and its forks go back on the sidebar, and pi-sync catches them up when they
// load, as it does any conversation. A detached copy is loaded first, which attaches it when the sync server lists
// the conversation (the supervisor does that for every load); when that fails nothing opens, since typing into the
// stale copy would fork the conversation. Returns { restored, syncError? }.
export async function restoreSession(sup, hub, sessionId) {
  if (!loadClosed().has(sessionId)) return { restored: false };
  const ids = [sessionId, ...(await descendantsOf(sup, sessionId))];
  const loaded = [];
  for (const id of ids.filter(id => sup.syncCopy?.(id)?.detached)) {
    try { await sup.load(id); loaded.push(id); }
    catch (error) {
      // Those attached before it are let go again: nothing holds or polls a conversation that stays closed.
      for (const done of loaded) await sup.unload?.(done).catch(() => undefined);
      return { restored: false, syncError: error.message || String(error) };
    }
  }
  // Read and written with nothing awaited between, so a close or an open running beside this one is not lost.
  const closed = loadClosed();
  for (const id of ids) closed.delete(id);
  saveClosed(closed);
  hub.emit(sessionId, "session_meta", {});
  return { restored: true };
}

function failure(code, extra = {}) {
  return Object.assign(new Error(code), { code, ...extra });
}
