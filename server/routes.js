import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import fs from "node:fs";
import { execFile } from "node:child_process";
import path from "node:path";
import {
  chatsDir, loadBindings, loadConfig, newId, normalizeHookSets, normalizeHooks, normalizePiConfig, normalizeSyncConfig, normalizeThinkingLevel, repositorySource, reposRoot, resolvePath, saveBindings, saveConfig, slug, syncConfig, worktreeRoot, worktreeTarget,
} from "./config.js";
import { chatsListing, chatsState, folderState, projectState, sessionWorkspace, sessionsUsingWorkspaceAsync } from "./domain.js";
import { cleanupCandidate, closeSession, restoreSession, findProjectByWorkspace, findProjectByWorkspaceAsync } from "./lifecycle.js";
import { hub } from "./events.js";
import * as ws from "./workspaces.js";
import { AuthFlowManager } from "./auth-flows.js";
import { GitHubClient, GitHubDeviceFlowManager, normalizeGitHubOwner } from "./github.js";
import { cloneRepository } from "./repositories.js";
import { DEFAULT_DIFF_TARGET, readFileTree, readFileTreeAsync, readFileView, readFileViewAsync } from "./file-explorer.js";
import { hookResult, projectHooks, runHook } from "./hooks.js";
import { resolveProjectEnvironment } from "./project-environment.js";
import { gitCredentialEnvironment } from "./git-credentials.js";
import { API_CAPABILITIES, API_CONTRACT_VERSION, BUILD_ID } from "./version.js";
import { createOperationReporter, operationRequestId } from "./operations.js";
import { readLogs, logFileName } from "./logging.js";
import { assertRepositoryIdentity } from "./repository-admission.js";
import {
  err, safe, withRepositoryAdmission, formatDuration,
  repositorySourceState, settingsState,
  projectContext, projectContextAsync, requestedContext, requestedContextAsync, bindSessionToContext, bindRehomedSession,
  boundProject, branchContext, branchContextAsync, primaryBranch, ensureBranchContext, sessionBelongsToProject,
} from "./routes/shared.js";
import { register as registerState } from "./routes/state.js";
import { register as registerGithub } from "./routes/github.js";
import { register as registerProviders } from "./routes/providers.js";
import { register as registerEvents } from "./routes/events.js";
import { register as registerAttach } from "./routes/attach.js";
import { createAttachHub } from "./attach.js";
import { register as registerExtensionUi } from "./routes/extension-ui.js";
import { register as registerChats } from "./routes/chats.js";
import { register as registerProjects } from "./routes/projects.js";
import { register as registerContexts } from "./routes/contexts.js";
import { register as registerFiles } from "./routes/files.js";
import { register as registerSessions } from "./routes/sessions.js";
import { register as registerWorkspaces } from "./routes/workspaces.js";
import { register as registerHooks } from "./routes/hooks.js";
import { register as registerLifecycle } from "./routes/lifecycle.js";
import { register as registerBranches } from "./routes/branches.js";
import { register as registerSettings } from "./routes/settings.js";
import { register as registerMemory } from "./routes/memory.js";
import { createMemSyncer, register as registerMem } from "./routes/mem.js";
import { createTodos, register as registerInbox } from "./routes/inbox.js";
import { register as registerDiagnostics } from "./routes/diagnostics.js";
import { registerRemoteRoutes, remoteWorkspacesFromEnv } from "./remote-workspaces.js";
import { registerMachineLoginRoutes } from "./machine-login.js";
import { createUsage, registerUsageRoute } from "./usage.js";
import { registerRemoteSessionRoutes, remoteSessionsFromEnv } from "./remote-sessions.js";
import { registerMockWorkers } from "./supervisor/mock.js";
import { createPush, registerPushRoutes } from "./push.js";
import { primeRunnerClientFromEnv, registerPrimeRunnerRoutes } from "./prime-runner-client.js";

export function buildApi(sup, { extensionUi = null, remoteSessions: injectedRemoteSessions = null, primeRunner: injectedPrimeRunner = undefined, memSync = null } = {}) {
  const api = new Hono();
  const guardedWorkspaceSessions = async (project, workspacePath, allowStreaming = false) => {
    const sessions = await sessionsUsingWorkspaceAsync(project, workspacePath, sup);
    if (!allowStreaming && sessions.some(session => sup.isStreaming(session.id))) throw Object.assign(new Error("sessions_active"), { code: "sessions_active" });
    return sessions;
  };
  const authFlows = new AuthFlowManager(sup);
  const github = new GitHubClient();
  const githubFlows = new GitHubDeviceFlowManager(github);
  const remoteSessions = injectedRemoteSessions ?? remoteSessionsFromEnv(process.env, { hub });
  const remote = remoteWorkspacesFromEnv(process.env, { hub, sup });
  const todos = createTodos({ hub });
  const attach = createAttachHub({ sup, hub, extensionUi });
  const deps = {
    todos, attach, remote, remoteSessions, sup, extensionUi, hub, github, githubFlows, authFlows, guardedWorkspaceSessions,
    streamSSE, fs, execFile, path, ws, API_CAPABILITIES, API_CONTRACT_VERSION, BUILD_ID,
    chatsDir, loadBindings, loadConfig, newId, normalizeHookSets, normalizeHooks, normalizePiConfig,
    normalizeSyncConfig, normalizeThinkingLevel, repositorySource, reposRoot, resolvePath,
    saveBindings, saveConfig, slug, syncConfig, worktreeRoot, worktreeTarget,
    chatsListing, chatsState, folderState, projectState, sessionWorkspace, sessionsUsingWorkspaceAsync,
    cleanupCandidate, closeSession, restoreSession, findProjectByWorkspace, findProjectByWorkspaceAsync,
    normalizeGitHubOwner, cloneRepository, DEFAULT_DIFF_TARGET, readFileTree, readFileTreeAsync, readFileView, readFileViewAsync,
    hookResult, projectHooks, runHook, resolveProjectEnvironment, gitCredentialEnvironment,
    createOperationReporter, operationRequestId, readLogs, logFileName, assertRepositoryIdentity,
    err, safe, withRepositoryAdmission, formatDuration, repositorySourceState, settingsState,
    projectContext, projectContextAsync, requestedContext, requestedContextAsync,
    bindSessionToContext, bindRehomedSession, boundProject, branchContext, branchContextAsync,
    primaryBranch, ensureBranchContext, sessionBelongsToProject,
  };
  const push = createPush({
    hub,
    describe: id => {
      const live = remoteSessions?.list().find(s => s.id === id);
      if (live) return { title: live.title, project: live.project, device: live.device };
      return { title: remote?.sessionTitle(id), background: remote?.agentOf(id)?.kind === "run" };
    },
  });
  // First, so it sees messages before the routes that answer them.
  registerPushRoutes(api, push);
  // Workers are otherwise only listened to once a browser asks for the state.
  if (remote && push.hasDevices()) void remote.refresh().catch(() => {});
  if (remoteSessions) {
    registerRemoteSessionRoutes(api, remoteSessions, { sup, remote });
    registerMachineLoginRoutes(api, remoteSessions, authFlows);
  }
  registerUsageRoute(api, createUsage({ sup, remoteSessions }));
  if (remote) registerRemoteRoutes(api, remote);
  else if (process.env.PI_WEB_MODE === "mock") registerMockWorkers(api);
  registerState(api, deps);
  registerGithub(api, deps);
  registerProviders(api, deps);
  registerEvents(api, deps);
  registerAttach(api, deps);
  registerExtensionUi(api, deps);
  registerChats(api, deps);
  registerProjects(api, deps);
  registerContexts(api, deps);
  registerFiles(api, deps);
  registerSessions(api, deps);
  registerWorkspaces(api, deps);
  registerHooks(api, deps);
  registerLifecycle(api, deps);
  registerBranches(api, deps);
  registerSettings(api, deps);
  registerMemory(api, deps);
  const primeRunner = injectedPrimeRunner !== undefined ? injectedPrimeRunner : primeRunnerClientFromEnv(process.env);
  registerPrimeRunnerRoutes(api, { primeRunner, remote });
  registerMem(api);
  registerInbox(api, { hub, todos });
  registerDiagnostics(api, { remote, remoteSessions, primeRunner, memSync: memSync ?? createMemSyncer() });

  api.attach = attach;
  return api;
}
