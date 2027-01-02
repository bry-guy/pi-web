// Real supervisor: pi SDK in-process. The adapter deliberately keeps Pi's
// session-entry ids as the canonical transcript identity. The web event ids
// are derived from those entries (or their known parent while an entry is
// streaming), so a snapshot and its replay address the same records.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { exportSyncEnvironment, loadBindings, loadConfig, prepareSessionVisibilityReplacement } from "../config.js";
import { commandInfo, parseSlashCommand } from "../commands.js";
import { activityFromEntry, activityFromToolResult, normalizeActivity } from "../activity.js";
import { SubagentActivityStore } from "../subagent-activity.js";
import { AGY_SIGN_IN_EXTENSION, FOLLOW_UP_EXTENSION, MODEL_TIERS_EXTENSION, PRIME_DM_EXTENSION, PRIME_BRIEF_EXTENSION, PiConfiguration, WEB_SUBAGENT_EXTENSION, isAntigravityBridgeSource, publicError, sourceOf, updatePackages } from "../pi-configuration.js";
import { PRIME_SESSION } from "../follow-ups.js";
import { GitHubClient } from "../github.js";
import { findProjectByWorkspace } from "../lifecycle.js";
import { gitCredentialEnvironment } from "../git-credentials.js";
import { resolveProjectEnvironment } from "../project-environment.js";
import { activePiSyncExtensionPath } from "../pi-sync.js";
import { ExtensionUiHost } from "../extension-ui.js";
import { writeLog } from "../logging.js";
import { checkAuthStatus as checkAgyAuthStatus, loginWithInteraction as loginAgy, logout as logoutAgy } from "../extensions/agy-sign-in.js";

function errorDetails(error) {
  const parts = [];
  const seen = new Set();
  let current = error;
  while (current && !seen.has(current)) {
    seen.add(current);
    if (current.stack || current.message) parts.push(current.stack || current.message);
    if (current.stderr) parts.push(current.stderr);
    current = current.cause;
  }
  return publicError(parts.join("\nCaused by: "));
}

function packageFailureMessage(error, configured, failed) {
  const total = configured.length;
  const count = failed.length || (total ? 1 : 0);
  const affected = total
    ? ` for ${count} of ${total} configured package${total === 1 ? "" : "s"}`
    : "";
  const detail = errorDetails(failed.at(-1)?.error || error);
  return `Pi package setup failed${affected}; affected packages were skipped. ${detail}`;
}

export function isPackageSetupFailure(error) {
  return /\b(?:npm|pnpm|bun|git)\b[\s\S]*\b(?:failed with (?:code|signal)|ENOENT)\b/i.test(errorDetails(error));
}

// Subscription providers that ship as Pi extensions. Only their providers are taken, not their tools or commands.
async function registerExtensionProviders(SDKModule, runtime, extensionPaths) {
  const loader = new SDKModule.DefaultResourceLoader({
    cwd: process.cwd(),
    agentDir: SDKModule.getAgentDir(),
    settingsManager: SDKModule.SettingsManager.inMemory(),
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    additionalExtensionPaths: extensionPaths,
  });
  await loader.reload();
  const { errors, runtime: extensionRuntime } = loader.getExtensions();
  for (const error of errors || []) console.error(`pi-web: provider extension ${error.path} failed to load: ${error.error}`);
  for (const { name, config } of extensionRuntime.pendingProviderRegistrations) runtime.registerProvider(name, config);
  for (const { definition } of extensionRuntime.pendingVirtualModelRegistrations || []) runtime.registerVirtualModel(definition);
}

let sdk = null;
async function SDK() {
  if (!sdk) sdk = await import("@earendil-works/pi-coding-agent");
  return sdk;
}

function persistManager(manager, code = "session_persistence_unavailable") {
  const file = manager.getSessionFile?.();
  if (!file) throw Object.assign(new Error(code), { code });
  if (!fs.existsSync(file)) {
    if (typeof manager._rewriteFile !== "function") {
      throw Object.assign(new Error(code), { code });
    }
    manager._rewriteFile();
    // Pi 0.84 defers a new session file until its first assistant message.
    // Marking it flushed makes subsequent custom/session-info entries append.
    manager.flushed = true;
  }
  return file;
}

function commandArgument(args) {
  const value = String(args || "").trim();
  return value || null;
}

function exportFormat(args) {
  const value = commandArgument(args)?.toLowerCase();
  if (!value) return "html";
  if (value === "html" || value.endsWith(".html")) return "html";
  if (value === "jsonl" || value.endsWith(".jsonl")) return "jsonl";
  throw Object.assign(new Error("usage: /export [html|jsonl]"), { code: "command_usage" });
}

async function dirStamp(dir) {
  try {
    const names = (await fs.promises.readdir(dir)).filter(name => name.endsWith(".jsonl")).sort();
    const stats = await Promise.all(names.map(name => fs.promises.stat(path.join(dir, name)).then(st => `${name}:${st.mtimeMs}:${st.size}`, () => name)));
    return stats.join("|");
  } catch { return null; }
}

export class RealSupervisor {
  constructor(hub) {
    this.hub = hub;
    this.extensionUi = new ExtensionUiHost({ hub, supervisor: this }); // binds dialogs and status for every SDK session
    this.live = new Map();       // sessionId -> attached runtime state
    this.paths = new Map();      // sessionId -> session file path
    this.info = new Map();       // sessionId -> discovered SessionInfo metadata
    this.sessionSummaries = new Map(); // session file -> { stamp, cwd, model }; re-read when mtime/size change
    this.runtime = null;         // shared ModelRuntime for all attached sessions
    this.runtimePromise = null;   // prevents concurrent runtime initialization
    this.attachPromises = new Map(); // sessionId -> in-flight attach
    this.sharing = new Map();        // sessionId -> a detached copy being attached to pi-sync as it loads
    this.unloading = new Map();      // sessionId -> its shutdown still under way; a load of that id waits for it
    this.unloadWaitMs = 5_000;       // how long a close waits for that shutdown
    this.unloadLimitMs = 30_000;     // when a shutdown that never ends is given up on
    this.pendingPrompts = new Map();
    this.preferredPaths = new Map();
    this.sessionCreateTail = Promise.resolve(); // serialize SDK resource setup
    this.models = null;
    this.modelError = null;
    this.packageSetupError = null;
    this.packageSources = null;
    this.packageStatus = null;
    this.packagesUpdated = null; // one package update per start and per configuration reload
    this.agyAuthCache = null;    // { at, status } short-lived cache for `agy login --status`
    this._checkAgyAuth = checkAgyAuthStatus;
    this._loginAgy = loginAgy;
    this._logoutAgy = logoutAgy;
    this.piConfiguration = new PiConfiguration();
    this._rawEventListeners = new Set();
    this._lifecycleListeners = new Set();
  }

  onRawSessionEvent(listener) {
    this._rawEventListeners.add(listener);
    return () => this._rawEventListeners.delete(listener);
  }

  onSessionLifecycle(listener) {
    this._lifecycleListeners.add(listener);
    return () => this._lifecycleListeners.delete(listener);
  }

  _emitLifecycle(kind, id, info) {
    for (const listener of this._lifecycleListeners) {
      try { listener(kind, id, info); } catch {}
    }
  }

  async attachSession(id) {
    return await this._attachById(id);
  }

  /** Updates the configured packages once, before the first session loads them. A failed update is logged, never thrown. */
  updatePackages() {
    this.packagesUpdated ||= (async () => {
      const SDKModule = await SDK();
      const agentDir = SDKModule.getAgentDir();
      // The agent dir as cwd: no project-scope settings there, so only the profile's packages are touched.
      const { settingsManager } = await this.piConfiguration.createSettingsManager(agentDir, agentDir, SDKModule.SettingsManager);
      await updatePackages(new SDKModule.DefaultPackageManager({ cwd: agentDir, agentDir, settingsManager }), settingsManager.getGlobalSettings().packages);
    })().catch(error => console.warn(`pi-web: Pi packages were not updated: ${publicError(error)}`));
    return this.packagesUpdated;
  }

  /** Whether the worker's packages (profile and PI_WEB_PACKAGES) include @estebanforge/pi-antigravity-bridge. */
  async _antigravityBridgeConfigured(SDKModule) {
    const agentDir = SDKModule.getAgentDir();
    const { settingsManager } = await this.piConfiguration.createSettingsManager(agentDir, agentDir, SDKModule.SettingsManager);
    return (settingsManager.getGlobalSettings().packages || []).some(pkg => isAntigravityBridgeSource(sourceOf(pkg)));
  }

  async _providerExtensions(SDKModule) {
    this.antigravityBridge = await this._antigravityBridgeConfigured(SDKModule);
    const paths = [MODEL_TIERS_EXTENSION];
    if (!this.antigravityBridge) return paths;
    const agentDir = SDKModule.getAgentDir();
    await this.updatePackages();
    const { settingsManager } = await this.piConfiguration.createSettingsManager(agentDir, agentDir, SDKModule.SettingsManager);
    const { extensions } = await new SDKModule.DefaultPackageManager({ cwd: agentDir, agentDir, settingsManager }).resolve();
    const bridgePaths = extensions.filter(extension => extension.enabled && isAntigravityBridgeSource(extension.metadata?.source)).map(extension => extension.path);
    return [...bridgePaths, ...paths];
  }

  async _agyAuthStatus({ fresh = false } = {}) {
    const now = Date.now();
    if (!fresh && this.agyAuthCache && now - this.agyAuthCache.at < 5_000) return this.agyAuthCache.status;
    const status = await this._checkAgyAuth().catch(() => ({ installed: false, signedIn: false, account: null }));
    this.agyAuthCache = { at: now, status };
    globalThis.__piWebAgySignIn = { ...(globalThis.__piWebAgySignIn || {}), signedIn: status.signedIn };
    return status;
  }

  _clearAgyModelsCache(SDKModule) {
    try {
      fs.rmSync(path.join(SDKModule.getAgentDir(), "antigravity-bridge", "models-cache.json"), { force: true });
    } catch { /* cache is optional */ }
  }

  async _clearStaleAntigravityCredential(runtime) {
    // pi-antigravity-bridge uses apiKey: "not-used" and delegates OAuth to `agy`.
    // A leftover OAuth entry in auth.json makes pi-ai's checkProviderAuth() short-circuit
    // to undefined and hide every antigravity/* model from the runtime.
    const provider = runtime.getProviders?.().find(item => item.id === "antigravity");
    if (!provider || provider.auth?.oauth) return;
    if (await runtime.checkAuth("antigravity").catch(() => undefined)) return;
    const credentials = await runtime.listCredentials?.().catch(() => []) || [];
    if (!credentials.some(item => item.providerId === "antigravity")) return;
    await runtime.logout("antigravity").catch(() => {});
  }

  async _refreshAntigravityProvider(runtime) {
    const SDKModule = await SDK();
    this._clearAgyModelsCache(SDKModule);
    const extensionPaths = await this._providerExtensions(SDKModule);
    if (extensionPaths.length) await registerExtensionProviders(SDKModule, runtime, extensionPaths);
    await this._clearStaleAntigravityCredential(runtime);
    await runtime.refresh?.({ allowNetwork: false }).catch(() => {});
    if (globalThis.__piWebAgySignIn) globalThis.__piWebAgySignIn.signedIn = true;
  }

  async _modelRuntime() {
    if (this.runtime) return this.runtime;
    if (!this.runtimePromise) {
      const initializing = (async () => {
        const SDKModule = await SDK();
        const runtime = await SDKModule.ModelRuntime.create();
        await this._providerExtensions(SDKModule)
          .then(extensionPaths => registerExtensionProviders(SDKModule, runtime, extensionPaths)).catch(error => console.error("pi-web: extension providers unavailable", publicError(error?.message || String(error))));
        if (this.antigravityBridge) {
          await this._clearStaleAntigravityCredential(runtime);
          await runtime.refresh?.({ allowNetwork: false }).catch(() => {});
          await this._agyAuthStatus({ fresh: true }).catch(() => {});
        }
        this.runtime = runtime;
        return runtime;
      })();
      this.runtimePromise = initializing;
      initializing.catch(() => {
        if (this.runtimePromise === initializing) this.runtimePromise = null;
      });
    }
    return this.runtimePromise;
  }

  async _withSessionCreateLock(task) {
    const previous = this.sessionCreateTail;
    let release;
    this.sessionCreateTail = new Promise(resolve => { release = resolve; });
    await previous;
    try {
      return await task();
    } finally {
      release();
    }
  }

  // Chats this process created or is running stay listed before their first prompt.
  isOpen(id) { return this.live.has(id) || !!this.opened?.has(id); }
  isLive(id) { return this.live.has(id); }

  async listSessions(cwd) {
    const { SessionManager } = await SDK();
    const infos = this._selectSessionInfos(await this._listInfos(SessionManager, cwd));
    const modelState = await this.modelState().catch(() => ({ models: [], effectiveDefault: null }));
    const availableModels = new Set((modelState.models || []).map(model => model.id));
    for (const info of infos) this.paths.set(info.id, info.path);
    return infos.map(info => {
      const { cwd: openedCwd, model: requestedModel } = this._sessionSummary(SessionManager, info.path);
      const liveModel = modelRef(this.live.get(info.id)?.session.model);
      const model = effectiveModelInfo(requestedModel, liveModel, availableModels, modelState.effectiveDefault);
      const recordedCwd = info.cwd || openedCwd || cwd;
      const item = {
        id: info.id,
        cwd: recordedCwd,
        name: info.name || null,
        parentSessionId: info.parentSessionPath ? this._idFromPath(info.parentSessionPath) : null,
        created: info.created,
        modified: info.modified,
        firstMessage: info.firstMessage || "",
        ...model,
      };
      this.info.set(info.id, { ...item, path: info.path, parentSessionPath: info.parentSessionPath || null });
      return item;
    });
  }

  // SessionManager.list parses every session file; /api/state polls it, so re-list only when a file changed.
  async _listInfos(SessionManager, cwd) {
    this.listCache ||= new Map();
    const cached = this.listCache.get(cwd);
    const stamp = cached?.dir ? await dirStamp(cached.dir) : null;
    if (cached && stamp !== null && stamp === cached.stamp) return cached.infos;
    const infos = await SessionManager.list(cwd);
    const dir = infos[0] ? path.dirname(infos[0].path) : null;
    this.listCache.set(cwd, { infos, dir, stamp: dir ? await dirStamp(dir) : null });
    return infos;
  }

  _sessionSummary(SessionManager, filePath) {
    let stamp = null;
    try { const stat = fs.statSync(filePath); stamp = `${stat.mtimeMs}:${stat.size}`; } catch { /* removed session */ }
    const cached = this.sessionSummaries.get(filePath);
    if (stamp && cached?.stamp === stamp) return cached;
    let manager;
    try { manager = SessionManager.open(filePath); } catch { /* malformed/removed session */ }
    const summary = { stamp, cwd: manager?.getCwd?.() || null, model: modelRefFromEntries(manager?.getBranch?.() || []) };
    if (stamp) this.sessionSummaries.set(filePath, summary);
    else this.sessionSummaries.delete(filePath);
    return summary;
  }

  _selectSessionInfos(infos) {
    const selected = new Map();
    for (const info of infos || []) {
      const current = selected.get(info.id);
      const preferred = this.preferredPaths.get(info.id);
      if (!current || info.path === preferred || (current.path !== preferred && (info.modified || 0) > (current.modified || 0))) selected.set(info.id, info);
    }
    return [...selected.values()];
  }

  _idFromPath(filePath) {
    for (const [id, fp] of this.paths) if (fp === filePath) return id;
    return path.basename(filePath).replace(/\.jsonl$/, "");
  }

  _boundCwd(id, fallback) {
    const bindings = loadBindings();
    return bindings[id]?.workspacePath || this.live.get(id)?.cwd || this.info.get(id)?.cwd || fallback || null;
  }

  /** Unused stub kept for clean interface compatibility. */
  syncCopy() { return null; }

  async _discover(id) {
    if (this.paths.has(id) || this.info.has(id)) return true;
    const { SessionManager } = await SDK();
    const infos = this._selectSessionInfos(await SessionManager.listAll());
    for (const info of infos) this.paths.set(info.id, info.path);
    const info = infos.find(item => item.id === id);
    if (!info) return false;
    this.info.set(info.id, {
      id: info.id, path: info.path, cwd: info.cwd || null,
      name: info.name || null,
      parentSessionId: info.parentSessionPath ? this._idFromPath(info.parentSessionPath) : null,
      created: info.created, modified: info.modified, firstMessage: info.firstMessage || "",
    });
    return true;
  }

  _managerFor(id, cwd) {
    const { SessionManager } = sdk || {};
    const file = this.paths.get(id) || this.info.get(id)?.path;
    if (!file || !SessionManager) throw new Error("unknown session " + id);
    const resolved = this._boundCwd(id, cwd);
    return SessionManager.open(file, undefined, resolved || undefined);
  }

  async _resolveModel(modelRef, runtime) {
    if (!modelRef) return undefined;
    runtime ||= await this._modelRuntime();
    const [provider, ...rest] = String(modelRef).split("/");
    const model = runtime.getModel(provider, rest.join("/"));
    if (!model) throw Object.assign(new Error("model_unavailable"), { code: "model_unavailable" });
    return model;
  }

  async _createConfiguredSession({ cwd, sessionManager, modelRuntime, model, sessionStartEvent = undefined }) {
    const SDKModule = await SDK();
    const runtime = modelRuntime || await this._modelRuntime();
    try {
      const agentDir = SDKModule.getAgentDir();
      exportSyncEnvironment();
      const syncExtensionPath = await activePiSyncExtensionPath();
      // A prime's session web collects follow-ups from (marked when web created it) also gets the follow-up tools.
      const prime = (sessionManager.getEntries?.() || []).some(entry => entry.type === "custom" && entry.customType === PRIME_SESSION);
      const primeDm = Boolean(process.env.PI_PRIME_DM_URL && process.env.PI_PRIME_DM_TOKEN);
      const bridge = !!this.antigravityBridge;
      const extensionPaths = [WEB_SUBAGENT_EXTENSION, MODEL_TIERS_EXTENSION, ...(prime ? [FOLLOW_UP_EXTENSION] : []), ...(primeDm ? [PRIME_DM_EXTENSION, PRIME_BRIEF_EXTENSION] : []), ...(bridge ? [AGY_SIGN_IN_EXTENSION] : []), ...(syncExtensionPath ? [syncExtensionPath] : [])];
      const resolved = await this.piConfiguration.resolve();
      const configuredPackages = Array.isArray(resolved.settings?.packages) ? resolved.settings.packages : [];
      await this.updatePackages();
      const loadResources = async (loadPackages, packageSources, resolveOnly = false) => {
        const { settingsManager } = await this.piConfiguration.createSettingsManager(
          cwd,
          agentDir,
          SDKModule.SettingsManager,
          { loadPackages, ...(packageSources !== undefined ? { packageSources } : {}) },
        );
        const resourceLoader = new SDKModule.DefaultResourceLoader({
          cwd,
          agentDir,
          settingsManager,
          additionalExtensionPaths: extensionPaths,
          extensionsOverride: result => {
            const hasUserTiers = result.extensions.some(extension => (
              path.resolve(extension.path || "") !== path.resolve(MODEL_TIERS_EXTENSION) &&
              /(?:^|[/\\])model-tiers\.[jt]s$/.test(extension.path || "")
            ));
            return {
              ...result,
              extensions: result.extensions.filter(extension => {
                if (hasUserTiers && path.resolve(extension.path || "") === path.resolve(MODEL_TIERS_EXTENSION)) return false;
                if (syncExtensionPath) {
                  if (
                    extension.commands?.has("sync") &&
                    path.resolve(extension.path || "") !== path.resolve(syncExtensionPath) &&
                    /(?:^|[/\\])pi-sync[/\\](?:.*[/\\])?extensions[/\\]sync\.[jt]s$/.test(extension.path || "")
                  ) return false;
                }
                return true;
              }),
            };
          },
        });
        if (resolveOnly) {
          const packageManager = new SDKModule.DefaultPackageManager({ cwd, agentDir, settingsManager });
          await packageManager.resolve();
        } else await resourceLoader.reload();
        return { settingsManager, resourceLoader };
      };

      let resources;
      if (this.packageSetupError && Array.isArray(this.packageSources)) {
        try {
          resources = await loadResources(true, this.packageSources);
          this.packageStatus = {
            configured: configuredPackages.length,
            loaded: this.packageSources.length,
            failed: Math.max(0, configuredPackages.length - this.packageSources.length),
          };
        } catch (error) {
          if (!isPackageSetupFailure(error)) throw error;
          this.packageSources = [];
          this.packageSetupError = packageFailureMessage(error, configuredPackages, [{ error }]);
          this.packageStatus = { configured: configuredPackages.length, loaded: 0, failed: configuredPackages.length ? 1 : 0 };
          resources = await loadResources(false);
        }
      } else {
        try {
          resources = await loadResources(true);
          // Pi >= 1.5 skips a package that fails to install and reports it as an extension warning instead of throwing.
          const warnings = resources.resourceLoader.getExtensions().warnings || [];
          const failedPackages = configuredPackages.flatMap(source => {
            const warning = warnings.find(w => w.path === (typeof source === "string" ? source : source?.source) && /failed to install/.test(w.warning));
            return warning ? [{ source, error: new Error(warning.warning) }] : [];
          });
          this.packageSources = configuredPackages.filter(source => !failedPackages.some(failed => failed.source === source));
          this.packageSetupError = failedPackages.length ? packageFailureMessage(null, configuredPackages, failedPackages) : null;
          this.packageStatus = { configured: configuredPackages.length, loaded: this.packageSources.length, failed: failedPackages.length };
        } catch (error) {
          if (!isPackageSetupFailure(error)) throw error;
          const workingPackages = [];
          const failedPackages = [];
          for (const source of configuredPackages) {
            try {
              await loadResources(true, [source], true);
              workingPackages.push(source);
            } catch (packageError) {
              failedPackages.push({ source, error: packageError });
            }
          }
          this.packageSources = workingPackages;
          this.packageSetupError = packageFailureMessage(error, configuredPackages, failedPackages);
          this.packageStatus = {
            configured: configuredPackages.length,
            loaded: workingPackages.length,
            failed: failedPackages.length || (configuredPackages.length && !workingPackages.length ? 1 : 0),
          };
          console.error("pi-web Pi package setup failed; skipping affected packages", this.packageSetupError);
          try {
            resources = await loadResources(true, workingPackages);
          } catch (finalError) {
            this.packageSources = [];
            this.packageSetupError = packageFailureMessage(finalError, configuredPackages, [...failedPackages, { error: finalError }]);
            this.packageStatus = { configured: configuredPackages.length, loaded: 0, failed: configuredPackages.length ? 1 : 0 };
            resources = await loadResources(false);
          }
        }
      }
      const { settingsManager, resourceLoader } = resources;
      const bash = SDKModule.createBashToolDefinition(cwd, {
        shellPath: settingsManager.getShellPath(),
        commandPrefix: settingsManager.getShellCommandPrefix(),
        spawnHook: context => {
          const project = findProjectByWorkspace(context.cwd)?.project;
          const projectEnvironment = resolveProjectEnvironment(project?.environment);
          return {
            ...context,
            env: gitCredentialEnvironment({ ...context.env, ...projectEnvironment }),
          };
        },
      });
      const hasThinkingLevel = (sessionManager.getBranch?.() || []).some(entry => entry.type === "thinking_level_change");
      const result = await SDKModule.createAgentSession({
        cwd,
        sessionManager,
        modelRuntime: runtime,
        settingsManager,
        resourceLoader,
        customTools: [bash],
        ...(model ? { model } : {}),
        // Without a web setting, Pi applies the profile's defaultThinkingLevel / per-model levels itself.
        ...(!hasThinkingLevel && loadConfig().defaultThinkingLevel ? { thinkingLevel: loadConfig().defaultThinkingLevel } : {}),
        ...(sessionStartEvent ? { sessionStartEvent } : {}),
      });
      await result.session.bindExtensions(this.extensionUi.extensionBindings(result.session.sessionId));
      const packageErrors = this.packageSetupError
        ? [{ path: "<pi-packages>", error: this.packageSetupError }]
        : [];
      this.piConfiguration.recordRuntime(resourceLoader, result.extensionsResult, result.session.sessionId, cwd, packageErrors, this.packageStatus);
      return result;
    } catch (error) {
      const detail = errorDetails(error);
      console.error("pi-web Pi resource setup failed", detail);
      this.piConfiguration.recordRuntimeError(new Error(detail));
      throw error;
    }
  }

  async _attach(id, cwd, requestedModel) {
    const cached = id && this.live.get(id);
    if (cached) return cached;
    const { SessionManager } = await SDK();
    const file = id && (this.paths.get(id) || this.info.get(id)?.path);
    const resolvedCwd = cwd || (id && this._boundCwd(id)) || process.cwd();
    const sessionManager = file
      ? SessionManager.open(file, undefined, resolvedCwd)
      : SessionManager.create(resolvedCwd);
    const runtime = await this._modelRuntime();
    // A conversation synchronized from another device may name a model this host lacks; open it with the web default.
    let unavailableModel = null;
    let selectedModel = requestedModel || await this.defaultModel();
    let model = await this._resolveModel(selectedModel, runtime).catch(error => {
      if (error?.code === "model_unavailable") { unavailableModel = requestedModel; return undefined; }
      throw error;
    });
    if (unavailableModel) {
      selectedModel = await this.defaultModel();
      model = await this._resolveModel(selectedModel, runtime);
    }
    const { session } = await this._withSessionCreateLock(() => this._createConfiguredSession({
      cwd: resolvedCwd,
      sessionManager,
      modelRuntime: runtime,
      model,
    }));
    const actualModel = modelRef(session.model);
    const fallback = unavailableModel && actualModel !== unavailableModel;
    this.paths.set(session.sessionId, session.sessionFile);
    this._registerLiveSession(session, resolvedCwd, {
      model: actualModel,
      ...(fallback ? { requestedModel: unavailableModel, modelFallback: true } : {}),
      ...(!actualModel && unavailableModel ? { requestedModel: unavailableModel, modelUnavailable: true } : {}),
    });
    // Once per conversation: in-place catch-ups reattach often.
    this.modelFallbackNoticed ??= new Set();
    if (unavailableModel && !this.modelFallbackNoticed.has(session.sessionId)) {
      this.modelFallbackNoticed.add(session.sessionId);
      const wanted = String(unavailableModel);
      const using = actualModel || "no model";
      this.hub?.emit(session.sessionId, "extension_ui_notify", { message: `${wanted} is not available here; using ${using}.`, level: "info" });
    }
    return this.live.get(session.sessionId);
  }

  _endTurnWithError(id, st, error, willRetry = false) {
    if (st.turnEnded) return;
    st.turnEnded = true;
    st.pendingMessages = [];
    const message = turnErrorMessage(error);
    const record = st.msgId && st.liveRecords?.get(st.msgId);
    if (record) delete record.streaming;
    if (st.msgId) this.hub.emit(id, "message_end", { messageId: st.msgId });
    this.hub.emit(id, "turn_end", { turnId: st.turnId, reason: "errored", error: message, ...(willRetry ? { willRetry } : {}) });
  }

  // Reports the final end of a turn whose last end said willRetry when no retry attempt started: once, as
  // agent_start clears retryPending. Runs on a failed auto_retry_end and when the prompt's run is over.
  _finishRetry(id, st) {
    if (!st?.retryPending) return;
    const { error } = st.retryPending;
    st.retryPending = null;
    const stopped = !!st.aborted;
    st.aborted = false;
    this.hub.emit(id, "turn_end", { turnId: st.turnId, reason: stopped ? "stopped" : "errored", ...(stopped ? {} : { error: turnErrorMessage(error) }) });
  }

  // ---- pi AgentEvent -> wire contract ----
  _onEvent(id, st, evt) {
    for (const listener of this._rawEventListeners) {
      try { listener(id, evt, st); } catch {}
    }
    const hub = this.hub;
    switch (evt.type) {
      case "entry_appended": {
        const entry = evt.entry;
        if (entry?.type === "message" && entry.message?.role === "user") {
          const record = { id: entry.id, role: "user", text: contentText(entry.message.content), images: contentImages(entry.message.content), at: entryTime(entry) || Date.now() };
          st.liveRecords.clear();
          st.liveRecords.set(record.id, record);
          st.assistantParent = entry.id;
          const pending = st.pendingMessages.shift();
          hub.emit(id, "user_record", { record, ...(pending?.clientMessageId ? { clientMessageId: pending.clientMessageId } : {}) });
        }
        const summary = entry?.type === "custom" && entry.customType === "pi-summarize" ? summaryRecord(entry) : null;
        if (summary) {
          st.liveRecords.set(summary.id, summary);
          hub.emit(id, "summary", { record: summary });
        }
        const native = agyNativeToolRecord(entry);
        if (native) {
          st.liveRecords.set(native.id, native);
          hub.emit(id, "tool_start", { toolId: native.id, name: native.tool, argsSummary: native.arg });
          hub.emit(id, "tool_end", { toolId: native.id, ok: !/^error(?:\s*·|$)/.test(native.meta), output: native.out, meta: native.meta });
        }
        const activity = activityFromEntry(entry);
        if (activity) {
          if (activity.kind === "agent" && activity.runId) {
            st.subagents ||= new SubagentActivityStore();
            const accepted = applySubagentEntry(st.subagents, activity, entry);
            if (!accepted) break;
            hub.emit(id, "activity", { record: accepted });
          } else {
            st.liveRecords.set(activity.id, activity);
            hub.emit(id, "activity", { record: activity });
          }
        }
        break;
      }
      case "compaction_start": {
        const record = compactionStartActivity();
        st.liveRecords.set(record.id, record);
        hub.emit(id, "activity", { record });
        break;
      }
      case "compaction_end": {
        const record = compactionEndActivity(evt);
        st.liveRecords.set(record.id, record);
        hub.emit(id, "activity", { record });
        break;
      }
      case "agent_start":
        st.retryPending = null;
        st.turnId = `t:${id}:${Date.now().toString(36)}`;
        st.turnEnded = false;
        hub.emit(id, "turn_start", { turnId: st.turnId });
        break;
      case "message_start":
        if (evt.message?.role === "assistant") {
          const parentId = st.session.sessionManager.getLeafId?.() || st.assistantParent || st.turnId;
          st.assistantParent = parentId;
          st.msgId = assistantRecordId(parentId);
          const record = { id: st.msgId, role: "assistant", text: "", streaming: true, at: Date.now() };
          st.liveRecords.set(st.msgId, record);
          hub.emit(id, "message_start", { messageId: st.msgId, role: "assistant" });
        }
        break;
      case "message_update": {
        const e = evt.assistantMessageEvent;
        if (e?.type === "thinking_delta" && e.delta && st.msgId) {
          const record = st.liveRecords.get(st.msgId);
          if (record) record.thinking = (record.thinking || "") + e.delta;
          hub.emit(id, "thinking_delta", { messageId: st.msgId, delta: e.delta });
          break;
        }
        if (e?.type === "text_delta" && e.delta && st.msgId) {
          const record = st.liveRecords.get(st.msgId);
          if (record) record.text += e.delta;
          hub.emit(id, "text_delta", { messageId: st.msgId, delta: e.delta });
        }
        break;
      }
      // An errored pi turn_end is followed at once by agent_end, which ends the turn: only it knows whether pi will retry.
      case "message_end":
        // A prime report (note()) is appended, then announced; the leaf is its entry, so the transcript's id matches.
        if (evt.message?.role === "custom" && evt.message.customType === PRIME_REPORT) {
          const record = reportRecord({ id: st.session.sessionManager.getLeafId?.(), content: evt.message.content, details: evt.message.details, timestamp: evt.message.timestamp });
          st.liveRecords.set(record.id, record);
          hub.emit(id, "report", { record });
          break;
        }
        if (evt.message?.role === "custom" && evt.message.customType === BRIDGE_MESSAGE) {
          const record = dmRecordFromCustom({ id: st.session.sessionManager.getLeafId?.() || `dm:${Date.now().toString(36)}`, content: evt.message.content, details: evt.message.details, timestamp: evt.message.timestamp });
          if (record) {
            st.liveRecords.set(record.id, record);
            hub.emit(id, "dm", { record });
          }
          break;
        }
        if (evt.message?.role === "assistant" && st.msgId) {
          const record = st.liveRecords.get(st.msgId);
          if (record) delete record.streaming;
          hub.emit(id, "message_end", { messageId: st.msgId });
        }
        break;
      case "tool_execution_start": {
        st.toolMeta.set(evt.toolCallId, { name: evt.toolName, t0: Date.now(), args: evt.args });
        const record = toolStartRecord(evt);
        st.liveRecords.set(record.id, record);
        hub.emit(id, "tool_start", {
          toolId: evt.toolCallId, name: evt.toolName,
          argsSummary: summarizeArgs(evt.toolName, evt.args),
        });
        if (evt.toolName === "dm_send") {
          const dm = dmRecordFromToolCall(evt.toolCallId, evt.args, Date.now());
          if (dm) {
            st.liveRecords.set(dm.id, dm);
            hub.emit(id, "dm", { record: dm });
          }
        }
        break;
      }
      case "tool_execution_end": {
        const m = st.toolMeta.get(evt.toolCallId) || {};
        const durationMs = m.t0 ? Date.now() - m.t0 : 0;
        const output = renderToolResult(evt.result);
        const activity = activityFromToolResult(evt.result, evt.toolCallId);
        if (activity) {
          st.liveRecords.set(activity.id, activity);
          hub.emit(id, "activity", { record: activity });
        }
        const record = st.liveRecords.get(evt.toolCallId);
        if (record) {
          record.out = output;
          record.meta = toolResultMeta(evt.isError, durationMs);
          delete record.running;
        }
        hub.emit(id, "tool_end", {
          toolId: evt.toolCallId, ok: !evt.isError, output,
          meta: "", durationMs,
        });
        if (m.name === "dm_send") {
          const dm = st.liveRecords.get(`dm:${evt.toolCallId}`);
          const peer = dmPeerFromResult(evt.result);
          if (dm && peer && peer !== dm.peer) {
            dm.peer = peer;
            hub.emit(id, "dm", { record: dm });
          }
        }
        const diff = maybeDiff(evt.toolName, m.args, evt.result);
        if (diff) {
          const diffRecord = toolDiffRecord(evt.toolCallId, diff);
          st.liveRecords.set(diffRecord.id, diffRecord);
          hub.emit(id, "diff", { toolId: evt.toolCallId, ...diff });
        }
        break;
      }
      case "agent_end": {
        const error = st.aborted ? "" : [...(evt.messages || [])].reverse().map(assistantErrorMessage).find(Boolean);
        if (error) {
          const ended = !st.turnEnded;
          this._endTurnWithError(id, st, error, evt.willRetry === true);
          if (ended && evt.willRetry === true) st.retryPending = { error };
          break;
        }
        if (st.turnEnded) break;
        const reason = st.aborted ? "stopped" : "done";
        st.aborted = false;
        st.turnEnded = true;
        hub.emit(id, "turn_end", { turnId: st.turnId, reason });
        break;
      }
      // pi announced a retry (agent_end willRetry) but gave up before starting it (cancelled or aborted).
      case "auto_retry_end":
        if (!evt.success) this._finishRetry(id, st);
        break;
      case "session_info_changed":
        hub.emit(id, "session_meta", { name: st.session.sessionName });
        break;
      case "queue_update":
        hub.emit(id, "queue_update", { steering: [...(evt.steering || [])], followUp: [...(evt.followUp || [])] });
        break;
      default: break;
    }
  }

  _registerLiveSession(session, cwd, extra = {}) {
    const st = {
      session,
      cwd,
      msgId: null,
      turnId: null,
      assistantParent: null,
      liveRecords: new Map(),
      pendingMessages: [],
      toolMeta: new Map(),
      subagents: new SubagentActivityStore(),
    };
    seedSubagentState(st);
    st.unsubscribe = session.subscribe(evt => this._onEvent(session.sessionId, st, evt));
    this.live.set(session.sessionId, st);
    this.info.set(session.sessionId, {
      ...(this.info.get(session.sessionId) || {}),
      ...extra,
      id: session.sessionId,
      path: session.sessionFile,
      cwd,
    });
    this._emitLifecycle("registered", session.sessionId, st);
    return st;
  }

  async allSessions() {
    const { SessionManager } = await SDK();
    const infos = this._selectSessionInfos(await SessionManager.listAll());
    for (const info of infos) this.paths.set(info.id, info.path);
    return infos.map(info => ({
      id: info.id,
      cwd: info.cwd || null,
      name: info.name || null,
      parentSessionId: info.parentSessionPath ? this._idFromPath(info.parentSessionPath) : null,
      created: info.created,
      modified: info.modified,
      firstMessage: info.firstMessage || "",
    }));
  }

  async sessionFile(id) {
    if (!await this._discover(id)) return null;
    return this.live.get(id)?.session?.sessionFile || this.paths.get(id) || this.info.get(id)?.path || null;
  }

  async createSession({ cwd, name, followUpDepth = null }) {
    const { SessionManager } = await SDK();
    const manager = SessionManager.create(cwd);
    if (name) manager.appendSessionInfo(name);
    // Kept in the session's own file, so the mark survives a worker restart and goes when the session is deleted.
    if (followUpDepth !== null) manager.appendCustomEntry(PRIME_SESSION, { depth: followUpDepth });
    const file = persistManager(manager);
    const id = manager.getSessionId();
    this.paths.set(id, file);
    this.info.set(id, {
      id, path: file, cwd, name: name || null, parentSessionId: null,
    });
    this.opened ??= new Set();
    this.opened.add(id);
    return { id };
  }

  async message(id, text, mode, images = [], clientMessageId = null) {
    const st = await this._attachForInput(id);
    if (this.pendingPrompts.has(id) && !st.session.isStreaming) throw Object.assign(new Error("The conversation is busy."), { code: "session_busy" });
    if (!isUsableModel(st.session.model) || (st.session.model?.provider === "tier" && !(await this.listModels()).some(m => m.provider !== "tier"))) {
      throw Object.assign(new Error("model_required"), { code: "model_required" });
    }
    if (clientMessageId) st.pendingMessages.push({ clientMessageId, text });
    if (mode === "steer" && st.session.isStreaming) {
      try { return await st.session.steer(text, images); }
      catch (error) {
        if (clientMessageId) st.pendingMessages = st.pendingMessages.filter(item => item.clientMessageId !== clientMessageId);
        throw error;
      }
    }
    if (mode === "followUp" && st.session.isStreaming) {
      try { return await st.session.followUp(text, images); }
      catch (error) {
        if (clientMessageId) st.pendingMessages = st.pendingMessages.filter(item => item.clientMessageId !== clientMessageId);
        throw error;
      }
    }
    this._startPrompt(id, async () => {
      await st.session.prompt(text, { images });
      // An input handler (e.g. pi-sync refusing while another device runs) can consume the prompt
      // without a user entry; drop its pending bubble so it neither lingers nor claims the next entry.
      if (clientMessageId && st.pendingMessages.some(item => item.clientMessageId === clientMessageId)) {
        st.pendingMessages = st.pendingMessages.filter(item => item.clientMessageId !== clientMessageId);
        this.hub.emit(id, "prompt_handled", { clientMessageId });
      }
    }, err => {
      if (clientMessageId) st.pendingMessages = st.pendingMessages.filter(item => item.clientMessageId !== clientMessageId);
      this._endTurnWithError(id, st, err);
    });
  }

  async commands(id) {
    const st = await this._attachById(id);
    return commandInfo({
      commands: st.session.extensionRunner?.getRegisteredCommands?.() || [],
      prompts: st.session.promptTemplates || [],
      skills: st.session.resourceLoader?.getSkills?.().skills || [],
    });
  }

  async exportSession(id, format = "html") {
    const st = await this._attachById(id);
    const normalized = format === "jsonl" ? "jsonl" : "html";
    // Pi defaults to the process cwd, which is read-only /app in the image.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-export-"));
    let file, body;
    try {
      file = normalized === "jsonl"
        ? st.session.exportToJsonl(path.join(dir, `${id}.jsonl`))
        : await st.session.exportToHtml(path.join(dir, `${id}.html`));
      body = fs.readFileSync(file);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    return {
      body,
      filename: path.basename(file),
      contentType: normalized === "jsonl" ? "application/jsonl; charset=utf-8" : "text/html; charset=utf-8",
    };
  }

  async shareSession(id) {
    const exported = await this.exportSession(id, "html");
    if (exported.body.length > 4_000_000) {
      throw Object.assign(new Error("session_export_too_large"), { code: "session_export_too_large" });
    }
    const client = new GitHubClient();
    const response = await client.request("/gists", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        description: "Pi session",
        public: false,
        files: { "session.html": { content: exported.body.toString("utf8") } },
      }),
    });
    const gist = await response.json();
    if (!gist?.html_url) throw Object.assign(new Error("github_unavailable"), { code: "github_unavailable" });
    return { url: gist.html_url };
  }

  async command(id, text, mode) {
    const parsed = parseSlashCommand(text);
    if (!parsed) throw Object.assign(new Error("invalid_slash_command"), { code: "invalid_slash_command" });
    const arg = commandArgument(parsed.args);

    if (parsed.name === "settings" || parsed.name === "login" || parsed.name === "logout") {
      return { action: "settings" };
    }
    if (parsed.name === "model" || parsed.name === "scoped-models") {
      if (parsed.name === "model" && arg) {
        await this.setModel(id, arg);
        return { action: "session_meta", model: arg };
      }
      return { action: "model-picker" };
    }
    if (parsed.name === "name") {
      if (!arg) {
        const st = await this._attachById(id);
        return { action: "notice", title: "Session name", message: st.session.sessionName || "No session name set." };
      }
      const name = await this.setName(id, arg);
      return { action: "session_meta", name };
    }
    if (parsed.name === "export") return { action: "download", format: exportFormat(parsed.args) };
    if (parsed.name === "copy") {
      const st = await this._attachById(id);
      const textToCopy = st.session.getLastAssistantText?.();
      if (!textToCopy) throw Object.assign(new Error("No agent messages to copy yet."), { code: "command_usage" });
      return { action: "copy", text: textToCopy };
    }
    if (parsed.name === "share") return { action: "share", ...(await this.shareSession(id)) };
    if (parsed.name === "session") {
      const st = await this._attachById(id);
      const stats = st.session.getSessionStats();
      return { action: "notice", title: "Session info", stats: {
        id: stats.sessionId, file: stats.sessionFile || null,
        messages: stats.totalMessages, user: stats.userMessages, assistant: stats.assistantMessages,
        tools: stats.toolCalls, toolResults: stats.toolResults, tokens: stats.tokens, cost: stats.cost,
      } };
    }
    if (parsed.name === "changelog") return { action: "notice", title: "Changelog", message: "See the Pi release notes in the configured Pi installation." };
    if (parsed.name === "hotkeys") return { action: "notice", title: "Web shortcuts", message: "Enter send · Shift+Enter newline · Alt+Enter follow-up · !command shell · /command Pi command." };
    if (parsed.name === "tree" || parsed.name === "resume") return { action: "sidebar" };
    if (parsed.name === "trust") return { action: "notice", title: "Project trust", message: "Web sessions run with the server's configured headless trust policy." };
    if (parsed.name === "new") return { action: "new" };
    if (parsed.name === "fork") return { action: "fork" };
    if (parsed.name === "compact") {
      const st = await this._attachById(id);
      try {
        await st.session.compact(arg || undefined);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message === "Already compacted") {
          return { action: "notice", title: "Compact", message: "Session is already compacted." };
        }
        if (message === "Nothing to compact (session too small)") {
          return { action: "notice", title: "Compact", message: "Nothing to compact yet; the session is too small." };
        }
        throw error;
      }
      return { action: "refresh", message: "Session context compacted.", notice: false };
    }
    if (parsed.name === "reload") {
      const st = await this._attachById(id);
      if (st.session.isStreaming || st.session.isCompacting) {
        throw Object.assign(new Error("Wait for the current response to finish before reloading."), { code: "command_busy" });
      }
      await st.session.reload();
      this._emitLifecycle("reloaded", id, st);
      return { action: "refresh", message: "Pi resources reloaded." };
    }
    if (parsed.name === "quit") return { action: "quit" };
    if (parsed.name === "debug") return { action: "notice", title: "Pi diagnostics", message: `Session ${id} · ${this.live.has(id) ? "attached" : "discovered"}` };
    if (parsed.name === "import") {
      throw Object.assign(new Error("Use /export to download a session; importing files from the browser is not enabled yet."), { code: "command_usage" });
    }

    const st = await this._attachForInput(id);
    if (this.pendingPrompts.has(id) && !st.session.isStreaming) throw Object.assign(new Error("The conversation is busy."), { code: "session_busy" });
    const extensionCommand = st.session.extensionRunner?.getCommand?.(parsed.name);
    if (extensionCommand) {
      const result = await extensionCommand.handler(parsed.args, st.session.extensionRunner.createCommandContext());
      return { action: "handled", name: parsed.name, ...(result?.outcome ? result : {}) };
    }
    const commands = await this.commands(id);
    const known = commands.some(command => command.name === parsed.name);
    if (!known) throw Object.assign(new Error("unknown_slash_command"), { code: "unknown_slash_command" });
    const options = st.session.isStreaming
      ? { source: "rpc", streamingBehavior: mode === "followUp" ? "followUp" : "steer" }
      : { source: "rpc" };
    this._startPrompt(id, () => st.session.prompt(parsed.text, options), error => this._endTurnWithError(id, st, error));
    return { action: "handled", name: parsed.name };
  }

  _startPrompt(id, task, onError) {
    this.pendingPrompts.set(id, (this.pendingPrompts.get(id) || 0) + 1);
    void Promise.resolve().then(task).catch(onError).finally(() => {
      const st = this.live.get(id);
      // A prompt rejected or queued during pi's retry backoff is not the end of the retried turn.
      if (!st?.session?.isStreaming) this._finishRetry(id, st);
      const remaining = this.pendingPrompts.get(id) - 1;
      if (remaining) this.pendingPrompts.set(id, remaining);
      else this.pendingPrompts.delete(id);
    });
  }

  /** Appends a read-only prime report to the conversation without a model call; mid-turn, pi defers it to the turn end. */
  async note(id, text, details) {
    const st = await this._attachForInput(id);
    await st.session.sendCustomMessage({ customType: PRIME_REPORT, content: text, display: true, details }, { triggerTurn: false });
  }

  async waitForIdle(id) {
    const st = await this._attachById(id);
    await st.session.waitForIdle();
  }

  async navigateTreeFromCommand(id, targetId, options) {
    const st = await this._attachById(id);
    return st.session.navigateTree(targetId, options);
  }

  async reloadSession(id) {
    const st = await this._attachById(id);
    await st.session.reload();
    this._emitLifecycle("reloaded", id, st);
  }

  async _replaceLiveSession(fromId, current, targetManager, { reason, withSession, setup, selectedText } = {}) {
    const targetFile = targetManager.getSessionFile();
    const targetId = targetManager.getSessionId();
    const fallbackCwd = targetManager.getCwd() || current.cwd;
    const visibility = prepareSessionVisibilityReplacement(fromId, targetId, fallbackCwd);
    const targetCwd = visibility.workspacePath || fallbackCwd;
    const existingTarget = this.live.get(targetId);
    if (existingTarget && existingTarget !== current) {
      if (this.pendingPrompts.has(targetId)) throw Object.assign(new Error("The target session is busy."), { code: "session_busy" });
      if (existingTarget.session.isStreaming) throw Object.assign(new Error("The target session is still running."), { code: "session_streaming" });
    }

    const snapshot = new Map([fromId, targetId].map(id => [id, {
      live: this.live.get(id),
      hasPath: this.paths.has(id),
      path: this.paths.get(id),
      hasPreferredPath: this.preferredPaths.has(id),
      preferredPath: this.preferredPaths.get(id),
      hasInfo: this.info.has(id),
      info: this.info.get(id),
    }]));
    const disposed = new Set();
    let replacement;
    let committed;
    const restoreMaps = () => {
      for (const [id, previous] of snapshot) {
        if (disposed.has(id)) this.live.delete(id);
        else if (previous.live) this.live.set(id, previous.live);
        else this.live.delete(id);
        if (previous.hasPath) this.paths.set(id, previous.path); else this.paths.delete(id);
        if (previous.hasPreferredPath) this.preferredPaths.set(id, previous.preferredPath); else this.preferredPaths.delete(id);
        if (previous.hasInfo) this.info.set(id, previous.info); else this.info.delete(id);
      }
    };
    const restoreLive = async id => {
      const previous = snapshot.get(id);
      if (!disposed.has(id) || !previous?.live) return;
      try {
        await this._attach(id, this._boundCwd(id, previous.live.cwd), await this._preferredModel(id));
      } catch {}
    };

    try {
      if (existingTarget && existingTarget !== current) {
        await this._disposeLiveState(existingTarget, reason, targetFile);
        this.live.delete(targetId);
        disposed.add(targetId);
      }
      if (current.session.isStreaming) await current.session.abort();
      await this._disposeLiveState(current, reason, targetFile);
      this.live.delete(fromId);
      disposed.add(fromId);
      if (targetFile) {
        this.paths.set(targetId, targetFile);
        this.preferredPaths.set(targetId, targetFile);
      }
      const runtime = await this._modelRuntime();
      const result = await this._withSessionCreateLock(() => this._createConfiguredSession({
        cwd: targetCwd,
        sessionManager: targetManager,
        modelRuntime: runtime,
        model: undefined,
        ...(targetFile ? { sessionStartEvent: {
          type: "session_start",
          reason,
          ...(current.session.sessionFile ? { previousSessionFile: current.session.sessionFile } : {}),
        } } : {}),
      }));
      replacement = result.session;
      this._registerLiveSession(replacement, targetCwd);
      if (setup) {
        await setup(targetManager);
        replacement.agent.state.messages = targetManager.buildSessionContext().messages;
      }
      await withSession?.(replacement.createReplacedSessionContext());
      committed = visibility.commit();
      this.hub.emit(fromId, "session_switched", {
        fromSessionId: fromId,
        toSessionId: targetId,
        cwd: targetCwd,
      });
      return { cancelled: false, ...(selectedText !== undefined ? { selectedText } : {}) };
    } catch (error) {
      const replacementState = replacement && this.live.get(targetId)?.session === replacement
        ? this.live.get(targetId)
        : null;
      if (replacementState) {
        await this._disposeLiveState(replacementState, reason, targetFile);
        if (this.live.get(targetId) === replacementState) this.live.delete(targetId);
      } else {
        try { replacement?.dispose?.(); } catch {}
      }
      const rollbackErrors = Array.isArray(error?.rollbackErrors) ? [...error.rollbackErrors] : [];
      try {
        committed?.rollback?.();
      } catch (rollbackError) {
        rollbackErrors.push(...(rollbackError instanceof AggregateError ? rollbackError.errors : [rollbackError]));
      }
      restoreMaps();
      await restoreLive(fromId);
      if (targetId !== fromId) await restoreLive(targetId);
      if (rollbackErrors.length) {
        if (error && (typeof error === "object" || typeof error === "function")) {
          try { Object.defineProperty(error, "rollbackErrors", { value: rollbackErrors, configurable: true }); } catch {}
        }
        writeLog("error", "session_visibility_recovery_failed", {
          sourceSessionId: fromId,
          failureCount: rollbackErrors.length,
        });
      }
      throw error;
    }
  }

  async switchSessionFromCommand(fromId, sessionPath, options = {}) {
    const current = await this._attachById(fromId);
    if (current.session.isStreaming) throw Object.assign(new Error("Wait for the current response to finish before switching sessions."), { code: "session_streaming" });
    const SDKModule = await SDK();
    const targetManager = SDKModule.SessionManager.open(sessionPath, undefined, options.cwdOverride);
    const before = await current.session.extensionRunner?.emit?.({
      type: "session_before_switch",
      reason: "resume",
      targetSessionFile: targetManager.getSessionFile(),
    });
    if (before?.cancel === true) return { cancelled: true };
    return this._replaceLiveSession(fromId, current, targetManager, {
      reason: "resume",
      withSession: options.withSession,
    });
  }

  async newSessionFromCommand(fromId, options = {}) {
    const current = await this._attachById(fromId);
    const before = await current.session.extensionRunner?.emit?.({ type: "session_before_switch", reason: "new" });
    if (before?.cancel === true) return { cancelled: true };
    const SDKModule = await SDK();
    const manager = current.session.sessionManager.isPersisted()
      ? SDKModule.SessionManager.create(current.cwd, current.session.sessionManager.getSessionDir())
      : SDKModule.SessionManager.inMemory(current.cwd);
    if (options.parentSession) manager.newSession({ parentSession: options.parentSession });
    return this._replaceLiveSession(fromId, current, manager, {
      reason: "new",
      setup: options.setup,
      withSession: options.withSession,
    });
  }

  async forkFromCommand(fromId, entryId, options = {}) {
    const current = await this._attachById(fromId);
    const position = options.position || "before";
    const entry = current.session.sessionManager.getEntry(entryId);
    if (!entry) throw new Error("Invalid entry ID for forking");
    let targetLeafId;
    let selectedText;
    if (position === "at") {
      targetLeafId = entry.id;
    } else {
      if (entry.type !== "message" || entry.message?.role !== "user") throw new Error("Invalid entry ID for forking");
      targetLeafId = entry.parentId;
      selectedText = contentText(entry.message.content);
    }
    const before = await current.session.extensionRunner?.emit?.({
      type: "session_before_fork",
      entryId,
      position,
    });
    if (before?.cancel === true) return { cancelled: true };
    if (!current.session.sessionManager.isPersisted()) return { cancelled: true };
    const SDKModule = await SDK();
    const sourceFile = current.session.sessionFile;
    if (!sourceFile) throw new Error("This session has not been saved yet. Wait for the first assistant response before forking it.");
    let targetManager;
    if (!targetLeafId) {
      targetManager = SDKModule.SessionManager.create(current.cwd, current.session.sessionManager.getSessionDir());
      targetManager.newSession({ parentSession: sourceFile });
    } else {
      const sourceManager = SDKModule.SessionManager.open(sourceFile, current.session.sessionManager.getSessionDir());
      const targetFile = sourceManager.createBranchedSession(targetLeafId);
      if (!targetFile) throw new Error("Failed to create forked session");
      targetManager = SDKModule.SessionManager.open(targetFile, current.session.sessionManager.getSessionDir());
    }
    return this._replaceLiveSession(fromId, current, targetManager, {
      reason: "fork",
      withSession: options.withSession,
      selectedText,
    });
  }

  async _preferredModel(id) {
    const known = this.info.get(id)?.model;
    if (known) return known;
    // `listSessions()` records model changes, but a session reached through a
    // direct route may only have gone through `_discover()`. Preserve an
    // explicit model recorded in that transcript before falling back to the
    // configured default for newly model-less sessions.
    try {
      await SDK();
      const manager = this._managerFor(id);
      const recorded = modelRefFromEntries(manager.getBranch?.() || []);
      if (recorded) {
        this.info.set(id, { ...(this.info.get(id) || {}), model: recorded });
        return recorded;
      }
    } catch { /* default resolution below handles unavailable/malformed state */ }
    return this.defaultModel();
  }

  async _attachById(id) {
    const st = this.live.get(id);
    if (st) return st;
    const pending = this.attachPromises.get(id);
    if (pending) return pending;
    const attaching = this._attachByIdOnce(id);
    this.attachPromises.set(id, attaching);
    try {
      return await attaching;
    } finally {
      if (this.attachPromises.get(id) === attaching) this.attachPromises.delete(id);
    }
  }

  async _attachByIdOnce(id) {
    // A session being let go finishes its shutdown first: two instances of one session would both write its file.
    await this.unloading.get(id);
    const st = this.live.get(id);
    if (st) return st;
    await this._discover(id);
    const file = this.paths.get(id) || this.info.get(id)?.path;
    if (!file) throw new Error("unknown session " + id);
    const attached = await this._attach(id, this._boundCwd(id), await this._preferredModel(id));
    return this.live.get(id) || attached;
  }

  async _attachForInput(id) {
    return this._attachById(id);
  }

  async load(id) { await this._attachForInput(id); }

  /** Messages waiting for the running turn: steering goes in at the next tool boundary, follow-ups after it ends. */
  queue(id) {
    const session = this.live.get(id)?.session;
    return { steering: [...(session?.getSteeringMessages?.() || [])], followUp: [...(session?.getFollowUpMessages?.() || [])] };
  }

  clearQueue(id) {
    const st = this.live.get(id);
    if (!st) return { steering: [], followUp: [] };
    const cleared = st.session.clearQueue();
    const texts = new Set([...cleared.steering, ...cleared.followUp]);
    st.pendingMessages = st.pendingMessages.filter(item => !texts.has(item.text));
    return cleared;
  }

  async stop(id) {
    const st = this.live.get(id);
    if (!st) return;
    st.aborted = true;
    await st.session.abort();
  }

  async _disposeLiveState(st, reason = "quit", targetSessionFile, limitMs = 5000) {
    this._emitLifecycle("disposed", st.session.sessionId, { reason, targetSessionFile });
    this.extensionUi.cancelSession(st.session.sessionId);
    const shutdown = Promise.resolve()
      .then(() => st.session.extensionRunner?.emit?.({ type: "session_shutdown", reason, ...(targetSessionFile ? { targetSessionFile } : {}) }))
      .catch(() => {});
    const timeout = new Promise(resolve => {
      const timer = setTimeout(resolve, limitMs);
      timer.unref?.();
    });
    await Promise.race([shutdown, timeout]);
    st.unsubscribe?.();
    try { st.session.dispose?.(); } catch {}
  }

  assertPiConfigurationReloadable() {
    if ([...this.live.values()].some(st => st.session.isStreaming)) {
      throw Object.assign(new Error("pi_configuration_busy"), { code: "pi_configuration_busy" });
    }
  }

  async reloadPiConfiguration({ report = null, sessionId = null } = {}) {
    this.assertPiConfigurationReloadable();
    report?.({ type: "phase", phase: "runtime-dispose", message: `Releasing ${this.live.size} idle Pi session runtime${this.live.size === 1 ? "" : "s"}.` });
    for (const st of this.live.values()) await this._disposeLiveState(st, "reload");
    this.live.clear();
    this.packageSetupError = null;
    this.packageSources = null;
    this.packageStatus = null;
    this.packagesUpdated = null;
    this.agyAuthCache = null;
    this.piConfiguration.invalidate();
    report?.({ type: "phase", phase: "runtime-load", message: "Reloading Pi profile settings and resources." });
    await this.piConfiguration.state({ force: true, report });
    await this.updatePackages();
    // The antigravity provider is chosen when the model runtime is created; no session holds it now.
    if (this.runtime && await this._antigravityBridgeConfigured(await SDK()) !== !!this.antigravityBridge) {
      this.runtime = null;
      this.runtimePromise = null;
    }
    if (sessionId) {
      try {
        report?.({ type: "phase", phase: "runtime-attach", message: `Attaching the refreshed resource runtime for ${sessionId}.` });
        await this._attachById(sessionId);
      } catch (error) {
        report?.({ type: "warning", phase: "runtime-attach", message: `The selected session was not reattached: ${publicError(error)}` });
      }
    }
    return this.piConfiguration.state({ report });
  }

  piConfigurationState() { return this.piConfiguration.state(); }

  isStreaming(id) { return !!this.live.get(id)?.session?.isStreaming; }
  // Any agent turn, compaction, or queued prompt keeps the worker awake.
  // Load the SDK, model runtime and extensions once after startup so the first
  // message doesn't pay for them. Touches no session, so it never counts as busy.
  async prewarm(cwd) {
    const started = performance.now();
    try {
      const SDKModule = await SDK();
      await this._modelRuntime();
      const agentDir = SDKModule.getAgentDir();
      await this.piConfiguration.resolve();
      await this.updatePackages();
      const { settingsManager } = await this.piConfiguration.createSettingsManager(cwd, agentDir, SDKModule.SettingsManager, { loadPackages: true });
      exportSyncEnvironment();
      const syncExtensionPath = await activePiSyncExtensionPath();
      await new SDKModule.DefaultResourceLoader({ cwd, agentDir, settingsManager, additionalExtensionPaths: [WEB_SUBAGENT_EXTENSION, ...(syncExtensionPath ? [syncExtensionPath] : [])] }).reload();
      console.log(`pi-web: prewarmed in ${Math.round(performance.now() - started)}ms`);
    } catch (error) {
      console.error("pi-web: prewarm failed (first message will load instead)", publicError(error?.message || String(error)));
    }
  }

  busy() {
    if (this.pendingPrompts.size) return true;
    for (const st of this.live.values()) if (st.session?.isStreaming || st.session?.isCompacting) return true;
    return false;
  }
  isCompacting(id) { return !!this.live.get(id)?.session?.isCompacting; }
  async transcript(id) {
    const st = this.live.get(id);
    if (st) return snapshotRecords(st);
    if (!await this._discover(id)) return [];
    await SDK();
    const manager = this._managerFor(id);
    return entriesToRecords(manager.getBranch?.() || []);
  }

  async meta(id) {
    await this._discover(id);
    const live = this.live.get(id);
    if (live) {
      return {
        id, cwd: this._boundCwd(id, live.cwd), name: live.session.sessionName || null,
        model: modelRef(live.session.model),
        parentSessionId: this.info.get(id)?.parentSessionId || null,
      };
    }
    const file = this.paths.get(id) || this.info.get(id)?.path;
    if (!file) return null;
    try {
      await SDK();
      const manager = this._managerFor(id);
      const branch = manager.getBranch();
      const info = this.info.get(id) || {};
      return {
        id,
        cwd: this._boundCwd(id, manager.getCwd()),
        name: manager.getSessionName?.() || info.name || null,
        model: modelRefFromEntries(branch),
        parentSessionId: info.parentSessionId || null,
      };
    } catch { return null; }
  }

  async deleteSession(id) {
    const refuseBusy = () => { if (this.isStreaming(id) || this.pendingPrompts.has(id)) throw Object.assign(new Error("session_streaming"), { code: "session_streaming" }); };
    refuseBusy();
    if (!await this._discover(id)) throw new Error("unknown session " + id);
    // A message may have arrived during the await.
    refuseBusy();
    const file = this.paths.get(id) || this.info.get(id)?.path;
    const st = this.live.get(id);
    if (st) {
      await this._disposeLiveState(st, "quit");
      this.live.delete(id);
    }
    if (file) {
      await fs.promises.rm(file, { force: true });
      // Its subagent transcripts (<session stem>/tasks).
      if (file.endsWith(".jsonl")) await fs.promises.rm(file.slice(0, -6), { recursive: true, force: true });
    }
    this.paths.delete(id);
    this.info.delete(id);
    this.opened?.delete(id);
  }

  /**
   * Lets go of a session without touching its file. Its extensions shut down, so pi-sync uploads what is left,
   * releases its lease and stops polling. The session leaves the map at once; its shutdown is kept in `unloading`
   * until it is over, and the next load of the session waits for that (_attachByIdOnce). The session is disposed
   * only then: disposing makes pi-sync's handler throw at its next step, which would cut a slow upload short.
   * Returns once the shutdown is over, or after `unloadWaitMs` while it goes on.
   */
  async unload(id) {
    const st = this.live.get(id);
    this.live.delete(id);
    this.opened?.delete(id);
    if (st) {
      const done = this._disposeLiveState(st, "quit", undefined, this.unloadLimitMs).finally(() => { if (this.unloading.get(id) === done) this.unloading.delete(id); });
      this.unloading.set(id, done);
    }
    let timer;
    await Promise.race([this.unloading.get(id), new Promise(resolve => { timer = setTimeout(resolve, this.unloadWaitMs); timer.unref?.(); })]);
    clearTimeout(timer);
  }

  async rehome(id, newCwd) {
    const st = this.live.get(id);
    if (st) {
      if (st.session.isStreaming) throw Object.assign(new Error("session_streaming"), { code: "session_streaming" });
      await this._disposeLiveState(st, "reload");
      this.live.delete(id);
    }
    if (!await this._discover(id)) throw new Error("unknown session " + id);
    // The durable binding is written by the route immediately after this
    // method. Keep the session header intact; _boundCwd() and meta() already
    // prefer that binding over the original Pi cwd.
    this.info.set(id, { ...(this.info.get(id) || {}), cwd: newCwd });
  }

  async listModels() {
    try {
      const runtime = await this._modelRuntime();
      let models = runtime.getAvailableSnapshot?.() || [];
      if (!models.length) {
        try { models = await runtime.getAvailable(); } catch { /* no configured provider/auth */ }
      }
      if (this.antigravityBridge) {
        const agyAuth = await this._agyAuthStatus();
        if (agyAuth.installed && !agyAuth.signedIn) {
          models = models.filter(model => model.provider !== "antigravity");
        }
      }
      if (!models.some(model => model.provider !== "tier")) {
        models = models.filter(model => model.provider !== "tier");
      }
      this.modelError = runtime.getError?.()
        ? { code: "model_runtime_error", message: "Model discovery reported a provider configuration error." }
        : null;
      this.models = models.map(modelInfo);
    } catch (error) {
      const detail = String(error?.message || error || "unknown error")
        .replace(/Bearer\s+[^\s,;]+/gi, "Bearer [redacted]")
        .replace(/sk-[A-Za-z0-9_-]+/g, "sk-[redacted]")
        .replace(/([?&](?:code|state|access_token|refresh_token)=)[^&\s]+/gi, "$1[redacted]");
      console.error("pi-web model discovery failed", detail);
      this.modelError = { code: "model_runtime_error", message: "Could not load models. Check Pi provider configuration." };
      this.models = [];
    }
    return this.models.map(m => ({ ...m }));
  }

  async modelState() {
    const configuredDefault = loadConfig().defaultModel || null;
    const models = await this.listModels();
    const configuredAvailable = configuredDefault && models.some(m => m.id === configuredDefault);
    // Without a web default, follow the Pi CLI: the profile's default model, then its first enabled model.
    let profileDefault = null;
    if (!configuredDefault) {
      const settings = (await this.piConfiguration.resolve().catch(() => null))?.settings || {};
      const id = settings.defaultProvider && settings.defaultModel ? `${settings.defaultProvider}/${settings.defaultModel}` : null;
      // shortcut: enabledModels entries match exactly (a ":level" suffix is dropped); globs are skipped.
      const enabled = (Array.isArray(settings.enabledModels) ? settings.enabledModels : []).map(entry => String(entry).replace(/:[a-z]+$/, ""));
      profileDefault = [id, ...enabled].find(candidate => candidate && models.some(m => m.id === candidate)) || null;
    }
    return {
      models,
      configuredDefault,
      effectiveDefault: configuredDefault ? (configuredAvailable ? configuredDefault : null) : (profileDefault || models[0]?.id || null),
      status: configuredDefault ? (configuredAvailable ? "available" : "unavailable") : "automatic",
      error: this.modelError,
    };
  }

  async defaultModel() {
    return (await this.modelState()).effectiveDefault;
  }

  async listProviders() {
    const runtime = await this._modelRuntime();
    const supported = new Set(["anthropic", "openai-codex", "antigravity", "openai", "google-ai-ultra"]);
    const models = await this.listModels();
    const availableByProvider = new Map();
    for (const model of models) {
      availableByProvider.set(model.provider, (availableByProvider.get(model.provider) || 0) + 1);
    }
    const providers = [];
    for (const provider of runtime.getProviders()) {
      if (!supported.has(provider.id)) continue;
      if (provider.id === "antigravity" && this.antigravityBridge) {
        const agyAuth = await this._agyAuthStatus();
        providers.push({
          id: provider.id,
          name: provider.name,
          configured: agyAuth.signedIn,
          source: agyAuth.signedIn ? "stored" : null,
          sourceLabel: agyAuth.signedIn ? (agyAuth.account || "Google OAuth") : null,
          authType: agyAuth.signedIn ? "oauth" : null,
          authMethods: [{ id: "oauth", label: "Antigravity (Google)", subscription: true }],
          availableModels: agyAuth.signedIn ? (availableByProvider.get(provider.id) || 0) : 0,
          canLogout: agyAuth.signedIn,
          error: !agyAuth.installed
            ? { code: "agy_not_installed", message: "agy CLI is not installed on this server." }
            : (this.modelError && !availableByProvider.get(provider.id) ? this.modelError : null),
        });
        continue;
      }
      const status = runtime.getProviderAuthStatus(provider.id) || {};
      const auth = await runtime.checkAuth(provider.id).catch(() => undefined);
      const authMethods = [];
      if (provider.auth.oauth) authMethods.push({
        id: "oauth",
        label: provider.auth.oauth.name,
        subscription: !!provider.auth.oauth.isSubscription,
      });
      if (provider.auth.apiKey?.login) authMethods.push({
        id: "api_key",
        label: provider.auth.apiKey.name,
        subscription: false,
      });
      const authLabel = auth?.type === "oauth"
        ? (provider.auth.oauth?.name || "OAuth")
        : auth?.type === "api_key"
          ? (provider.auth.apiKey?.name || "API key")
          : null;
      providers.push({
        id: provider.id,
        name: provider.name,
        configured: !!status.configured || !!auth,
        source: status.source || (auth?.source ? "environment" : null),
        sourceLabel: authLabel || status.label || null,
        authType: auth?.type || null,
        authMethods,
        availableModels: availableByProvider.get(provider.id) || 0,
        canLogout: !!auth && status.source === "stored",
        error: this.modelError && !availableByProvider.get(provider.id) ? this.modelError : null,
      });
    }
    return providers;
  }

  async loginProvider(providerId, authType, interaction) {
    const runtime = await this._modelRuntime();
    if (providerId === "antigravity" && this.antigravityBridge) {
      if (authType !== "oauth") throw Object.assign(new Error("unsupported_auth_type"), { code: "unsupported_auth_type" });
      await this._loginAgy(interaction);
      this.agyAuthCache = null;
      await this._refreshAntigravityProvider(runtime);
      await runtime.getAvailable(providerId).catch(() => []);
    } else {
      const headlessMethod = { "openai-codex": "device_code", anthropic: "copy_code" }[providerId];
      const loginInteraction = headlessMethod && authType === "oauth"
        ? {
          ...interaction,
          // The web app may be remote from the browser. Prefer the SDK's
          // headless path so users do not need a localhost callback server.
          prompt: prompt => {
            const device = prompt?.type === "select" && prompt.options?.find(option => option.id === headlessMethod);
            return device ? Promise.resolve(device.id) : interaction.prompt(prompt);
          },
        }
        : interaction;
      await runtime.login(providerId, authType, loginInteraction);
      await runtime.refresh({ providers: [providerId], allowNetwork: true, force: true });
      await runtime.getAvailable(providerId).catch(() => []);
    }
    this.models = null;
    this.modelError = null;
    // A no-model session may have been attached once to render its metadata
    // before the user logged in. Let the next prompt rebuild it with the new
    // runtime availability instead of keeping Pi's "unknown" sentinel.
    for (const [id, state] of this.live) {
      if (!isUsableModel(state.session.model) && !state.session.isStreaming) {
        state.unsubscribe?.();
        state.session.dispose?.();
        this.live.delete(id);
      }
    }
  }

  async logoutProvider(providerId) {
    const runtime = await this._modelRuntime();
    if (providerId === "antigravity" && this.antigravityBridge) {
      await this._logoutAgy();
      this.agyAuthCache = null;
      this._clearAgyModelsCache(await SDK());
      if (globalThis.__piWebAgySignIn) globalThis.__piWebAgySignIn.signedIn = false;
      this.models = null;
      this.modelError = null;
      return;
    }
    const credentials = await runtime.listCredentials();
    const stored = credentials.some(item => item.providerId === providerId);
    const status = runtime.getProviderAuthStatus(providerId) || {};
    if (!stored && status.configured) {
      throw Object.assign(new Error("credential_managed_by_environment"), { code: "credential_managed_by_environment" });
    }
    await runtime.logout(providerId);
    this.models = null;
    this.modelError = null;
  }

  async setModel(id, modelRef) {
    const st = await this._attachById(id);
    const runtime = st.session.modelRuntime || await this._modelRuntime();
    const model = await this._resolveModel(modelRef, runtime);
    await st.session.setModel(model);
    this.hub.emit(id, "session_meta", { model: modelRef });
  }

  async context(id) {
    const st = await this._attachById(id);
    const model = st.session.model || {};
    const window = Number(model.contextWindow) || null;
    const entry = [...(st.session.sessionManager.getBranch?.() || [])]
      .reverse().find(item => item?.type === "message" && item.message?.role === "assistant" && item.message?.usage);
    const usage = entry?.message?.usage;
    const input = Number(usage?.input) || 0;
    const cacheRead = Number(usage?.cacheRead) || 0;
    const cacheWrite = Number(usage?.cacheWrite) || 0;
    const used = usage ? input + cacheRead + cacheWrite : null;
    return {
      window,
      used,
      remaining: window && used != null ? Math.max(0, window - used) : null,
      percent: window && used != null ? Math.min(100, Math.round((used / window) * 100)) : null,
      input,
      cacheRead,
      cacheWrite,
      model: modelRef(model),
    };
  }

  async thinking(id) {
    const st = await this._attachById(id);
    return {
      level: st.session.thinkingLevel,
      levels: st.session.getAvailableThinkingLevels(),
      supported: st.session.supportsThinking(),
    };
  }

  async setThinking(id, level) {
    const st = await this._attachById(id);
    st.session.setThinkingLevel(String(level || "off"));
    const result = await this.thinking(id);
    this.hub.emit(id, "session_meta", { thinkingLevel: result.level });
    return result;
  }

  async setName(id, name) {
    const normalized = String(name || "").trim();
    const st = this.live.get(id);
    if (st) {
      st.session.setSessionName(normalized);
      this.info.set(id, { ...(this.info.get(id) || {}), name: normalized || null });
      this.hub.emit(id, "session_meta", { name: normalized || null });
      return normalized;
    }
    if (!await this._discover(id)) throw new Error("unknown session " + id);
    await SDK();
    const manager = this._managerFor(id);
    manager.appendSessionInfo(normalized);
    const info = this.info.get(id) || {};
    this.info.set(id, { ...info, name: normalized || null });
    this.hub.emit(id, "session_meta", { name: normalized || null });
    return normalized;
  }

  async fork(parentId, atRecordId, { cwd, name }) {
    const { SessionManager } = await SDK();
    await this._discover(parentId);
    const src = this.paths.get(parentId) || this.info.get(parentId)?.path;
    if (!src) throw new Error("unknown parent session");
    const sm = SessionManager.forkFrom(src, cwd);
    const entry = atRecordId ? sm.getEntry(atRecordId) : null;
    if (atRecordId && (!entry || entry.type !== "message" || entry.message?.role !== "user")) {
      throw Object.assign(new Error("bad_fork_record"), { code: "bad_fork_record" });
    }
    if (entry && !entry.parentId) sm.resetLeaf();
    const runtime = await this._modelRuntime();
    const { session } = await this._withSessionCreateLock(() =>
      this._createConfiguredSession({ cwd, sessionManager: sm, modelRuntime: runtime }),
    );
    if (entry?.parentId) await session.navigateTree(entry.parentId);
    if (name) session.setSessionName(name);
    const id = session.sessionId;
    this.paths.set(id, session.sessionFile);
    this.info.set(id, { id, path: session.sessionFile, cwd, parentSessionId: parentId });
    this._registerLiveSession(session, cwd, { parentSessionId: parentId });
    return { id };
  }

  async bangRecord(id, rec) {
    const st = this.live.get(id);
    if (!st && !await this._discover(id)) throw new Error("unknown session " + id);
    if (!st) await SDK();
    const manager = st?.session.sessionManager || this._managerFor(id);
    manager.appendCustomEntry("pi-web:bang", {
      id: rec.id, cmd: rec.cmd, meta: rec.meta, out: rec.out,
    });
    persistManager(manager, "bang_persistence_unavailable");
  }
}

export function effectiveModelInfo(requestedModel, liveModel, availableModels, defaultModel) {
  const requestedAvailable = requestedModel && availableModels.has(requestedModel);
  const model = liveModel || (requestedAvailable ? requestedModel : defaultModel) || null;
  if (!requestedModel || requestedAvailable || requestedModel === model) return { model };
  return model
    ? { model, requestedModel, modelFallback: true }
    : { model: null, requestedModel, modelUnavailable: true };
}

function isUsableModel(model) {
  return !!model && model.provider !== "unknown" && model.id !== "unknown" && model.api !== "unknown";
}

function modelRef(model) {
  if (!isUsableModel(model)) return null;
  const provider = model.provider;
  const id = model.id ?? model.modelId;
  return provider && id ? `${provider}/${id}` : null;
}

function modelInfo(model) {
  const id = modelRef(model);
  return {
    id,
    provider: model.provider,
    label: model.name || model.label || model.modelId || model.id || id,
  };
}

function modelRefFromEntries(entries) {
  const entry = [...(entries || [])].reverse().find(e => e.type === "model_change");
  return entry ? `${entry.provider}/${entry.modelId}` : null;
}

export function assistantRecordId(parentId) { return `a:${parentId || "root"}`; }
function entryHasSubagentRevision(entry) {
  return [entry?.data, entry?.details, entry?.message?.details]
    .some(value => Number.isSafeInteger(Number(value?.revision)) && Number(value.revision) > 0);
}
function applySubagentEntry(store, record, entry) {
  return entryHasSubagentRevision(entry)
    ? store.apply(record, { revisionProvided: true, allowResume: record.resuming })
    : store.applySnapshot(record);
}

export function formatDuration(durationMs) {
  return durationMs < 1000 ? `${Math.round(durationMs)}ms` : `${(durationMs / 1000).toFixed(1)}s`;
}

function seedSubagentState(st) {
  const branch = st.session.sessionManager.getBranch?.() || [];
  for (const record of entriesToRecords(branch)) {
    if (record.role !== "activity" || record.kind !== "agent" || !record.runId) continue;
    st.subagents.apply(record, { revisionProvided: true });
  }
}

function snapshotRecords(st) {
  const records = entriesToRecords(st.session.sessionManager.getBranch?.() || []);
  for (const record of st.subagents?.snapshot?.() || []) {
    const index = records.findIndex(item => item.id === record.id);
    if (index < 0) records.push(cloneRecord(record));
    else records[index] = cloneRecord(record);
  }
  for (const record of st.liveRecords.values()) {
    if (record.role === "assistant" && !record.streaming) continue;
    const existing = records.find(r => r.id === record.id);
    if (!existing) records.push(cloneRecord(record));
    else if (record.role === "activity") Object.assign(existing, cloneRecord(record));
    else if (record.streaming) Object.assign(existing, { text: record.text, ...(record.thinking ? { thinking: record.thinking } : {}), streaming: true });
  }
  return records;
}

export function entriesToRecords(entries) {
  const records = [];
  const tools = new Map();
  const dms = new Map();
  const subagents = new SubagentActivityStore();
  for (const entry of entries || []) {
    if (entry.type === "custom" && entry.customType === "pi-web:bang") {
      const d = entry.data || {};
      records.push({ id: d.id || entry.id, role: "bang", cmd: d.cmd || "", meta: d.meta || "", out: d.out || "" });
      continue;
    }
    let activity = activityFromEntry(entry);
    if (activity?.kind === "agent" && activity.runId) {
      activity = applySubagentEntry(subagents, activity, entry);
    }
    if (activity) {
      const index = records.findIndex(record => record.id === activity.id);
      if (index >= 0 && activity.key === "compaction") {
        records.splice(index, 1);
        records.push(activity);
      } else if (index >= 0) records[index] = activity;
      else records.push(activity);
    }
    if (entry.type === "custom" && entry.customType === "pi-summarize") {
      const summary = summaryRecord(entry);
      if (summary) records.push(summary);
      continue;
    }
    const native = agyNativeToolRecord(entry);
    if (native) {
      records.push(native);
      continue;
    }
    if (entry.type === "custom_message" && entry.customType === PRIME_REPORT) {
      records.push(reportRecord(entry));
      continue;
    }
    if (entry.type === "custom_message" && entry.customType === BRIDGE_MESSAGE) {
      const dm = dmRecordFromCustom(entry);
      if (dm) records.push(dm);
      continue;
    }
    if (entry.type === "custom" || entry.type === "custom_message") continue;
    if (entry.type !== "message") continue;
    const message = entry.message || {};
    if (message.role === "user") {
      records.push({
        id: entry.id,
        role: "user",
        text: contentText(message.content),
        images: contentImages(message.content),
        at: entryTime(entry),
      });
      continue;
    }
    if (message.role === "assistant") {
      const content = Array.isArray(message.content) ? message.content : [];
      const text = contentText(content.filter(c => c?.type === "text"));
      const thinking = content.filter(c => c?.type === "thinking" && c.thinking).map(c => c.thinking).join("\n\n");
      const at = entryTime(entry);
      const toolIds = content.filter(c => c?.type === "toolCall").map(c => c.id);
      if (text || thinking) records.push({ id: assistantRecordId(entry.parentId), role: "assistant", text, ...(thinking ? { thinking } : {}), toolIds, at });
      // A reply the provider refused or that failed keeps its reason in the file; show it, not an empty turn.
      if (message.stopReason === "error" && message.errorMessage) records.push({ id: `error:${entry.id}`, role: "error", text: turnErrorMessage(message.errorMessage), at });
      for (const c of content) {
        if (c?.type === "toolCall") {
          const record = { id: c.id, role: "tool", tool: c.name, arg: summarizeArgs(c.name, c.arguments || c.args), meta: "", out: "", at };
          records.push(record);
          tools.set(c.id, record);
          if (c.name === "dm_send") {
            const dm = dmRecordFromToolCall(c.id, c.arguments || c.args, at);
            if (dm) {
              records.push(dm);
              dms.set(c.id, dm);
            }
          }
        }
      }
      continue;
    }
    if (message.role === "toolResult" || message.role === "tool_result" || message.role === "tool") {
      const toolId = message.toolCallId || message.tool_call_id || message.id;
      const record = tools.get(toolId) || [...records].reverse().find(r => r.role === "tool" && !r.out);
      if (record) record.out = renderToolResult(message);
      const dm = dms.get(toolId);
      if (dm) {
        const peer = dmPeerFromResult(message);
        if (peer) dm.peer = peer;
      }
    }
  }
  return records;
}

function cloneRecord(record) {
  return { ...record, ...(record.lines ? { lines: record.lines.map(line => ({ ...line })) } : {}) };
}

function compactionStartActivity() {
  return normalizeActivity({
    id: "activity:compaction", kind: "status", key: "compaction", status: "running",
    title: "Compacting", summary: "context…",
  }, { source: "pi" });
}

function compactionEndActivity(evt) {
  const aborted = !!evt.aborted;
  const failed = !aborted && !evt.result;
  return normalizeActivity({
    id: "activity:compaction", kind: "status", key: "compaction",
    status: aborted ? "aborted" : failed ? "failed" : "completed",
    title: aborted ? "Compaction cancelled" : failed ? "Compaction failed" : "Context compacted",
    summary: evt.errorMessage || (aborted ? "Compaction cancelled." : "Session context compacted."),
  }, { source: "pi" });
}

function toolStartRecord(evt) {
  return {
    id: evt.toolCallId, role: "tool", tool: evt.toolName,
    arg: summarizeArgs(evt.toolName, evt.args), meta: "", out: "", at: Date.now(), running: true,
  };
}

// The Antigravity bridge keeps agy's own tool steps as display-only session entries, never Pi tool calls.
function agyNativeToolRecord(entry) {
  if (entry?.type !== "custom") return null;
  const data = entry.data || {};
  const text = value => (typeof value === "string" ? value : "");
  const firstLine = value => text(value).split(/\r?\n/, 1)[0].trim();
  if (entry.customType === "agy-poll-run") {
    const target = text(data.target) || "bridge call";
    const count = Number.isFinite(Number(data.count)) ? Math.max(0, Math.floor(Number(data.count))) : 0;
    const failed = data.state === "failed";
    const firstAt = timeOf(data.firstAt);
    const lastAt = timeOf(data.lastAt);
    const durationMs = firstAt && lastAt > firstAt ? lastAt - firstAt : 0;
    const polls = `${count} ${count === 1 ? "poll" : "polls"}`;
    const span = text(data.firstAt) && text(data.lastAt) ? `${text(data.firstAt)} → ${text(data.lastAt)}` : "";
    return {
      id: entry.id,
      role: "tool",
      tool: "bridge_poll_result",
      arg: `Poll ${target} (x${count}${failed ? ", failed" : ""})`,
      meta: toolResultMeta(failed, durationMs),
      out: [polls, span].filter(Boolean).join(" · "),
      at: entryTime(entry) || lastAt || firstAt,
    };
  }
  if (entry.customType !== "agy-native-event") return null;
  const failed = data.status === "failed";
  return {
    id: entry.id, role: "tool", tool: text(data.name) || "Antigravity",
    arg: text(data.path) || firstLine(data.query) || firstLine(data.command) || firstLine(data.output),
    meta: failed ? "error" : "",
    out: (!failed && text(data.diff)) || text(data.output),
    at: entryTime(entry),
  };
}

const PRIME_REPORT = "pi-web:prime-report";
const BRIDGE_MESSAGE = "bridge-message";
function reportRecord(entry) {
  return { id: entry.id, role: "report", text: reportText(contentText(entry.content), entry.details), at: entryTime(entry) };
}
// Peer DMs arrive as bridge-message custom_message entries with a boilerplate first paragraph naming the sender and reply handle.
function dmRecordFromCustom(entry) {
  const raw = contentText(entry.content).trim();
  if (!raw) return null;
  const senderMatch = raw.match(/^Peer message from "([^"]+)"/);
  const peer = String(entry.details?.sender || senderMatch?.[1] || "peer");
  const body = raw.replace(/^Peer message from [^\n]*(?:\n[^\n]+)*\n\n/, "").trim() || raw;
  return { id: entry.id, role: "dm", direction: "in", peer, text: body, at: entryTime(entry) };
}
export function dmRecordFromToolCall(toolCallId, args, at = 0) {
  if (!toolCallId || !args || typeof args !== "object") return null;
  const text = typeof args.text === "string" ? args.text.trim() : "";
  if (!text) return null;
  const peer = typeof args.to === "string" && args.to.trim() ? args.to.trim() : "peer";
  return { id: `dm:${toolCallId}`, role: "dm", direction: "out", peer, text, at };
}
export function dmPeerFromResult(result) {
  const raw = renderToolResult(result);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed?.sent_to === "string" && parsed.sent_to.trim() ? parsed.sent_to.trim() : null;
  } catch { return null; }
}
// The model reads the report's first paragraph (a label saying whose words follow); the chat shows details.head there.
export function reportText(text, details) {
  const cut = text.indexOf("\n\n");
  return typeof details?.head === "string" && cut >= 0 ? details.head + text.slice(cut) : text;
}

// pi-summarize writes a custom session entry that groups the tool calls it summarizes.
// Its title entries (kind "title") are not step summaries.
export function summaryRecord(entry) {
  const data = entry.data || {};
  if (data.kind === "title" || !data.text) return null;
  return {
    id: entry.id, role: "summary", text: String(data.text || ""),
    at: timeOf(data.at) || entryTime(entry),
    toolCallIds: Array.isArray(data.toolCallIds) ? data.toolCallIds.map(String) : [],
    ...(data.continues ? { continues: true } : {}),
  };
}

function entryTime(entry) {
  return timeOf(entry?.timestamp ?? entry?.message?.timestamp);
}

function timeOf(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  const parsed = Date.parse(String(value || ""));
  return Number.isFinite(parsed) ? parsed : 0;
}

function toolResultMeta(isError, durationMs) {
  return [isError ? "error" : "", durationMs ? formatDuration(durationMs) : ""].filter(Boolean).join(" · ");
}

function toolDiffRecord(toolCallId, diff) {
  return { id: `${toolCallId}:d`, role: "diff", file: diff.path, add: `+${diff.adds}`, del: `−${diff.dels}`, lines: flattenHunks(diff.hunks) };
}

function flattenHunks(hunks) {
  return (hunks || []).flatMap(h => [
    ...(h.header ? [{ sign: "", text: h.header }] : []),
    ...(h.lines || []),
  ]);
}

export function summarizeArgs(_toolName, args) {
  if (!args || typeof args !== "object") return "";
  const v = args.path || args.file_path || args.pattern || args.command || args.cmd || Object.values(args)[0];
  return typeof v === "string" ? v : JSON.stringify(v ?? "");
}

export function renderToolResult(result) {
  if (result == null) return "";
  if (typeof result === "string") return result;
  if (typeof result?.content === "string") return result.content;
  if (Array.isArray(result?.content)) {
    return result.content.map(c => (typeof c === "string" ? c : c.text ?? "")).join("\n");
  }
  if (typeof result?.output === "string") return result.output;
  if (typeof result?.text === "string") return result.text;
  try { return JSON.stringify(result, null, 2); } catch { return String(result); }
}

export function maybeDiff(toolName, args, result) {
  if (toolName !== "edit" && toolName !== "write") return null;
  const filePath = args?.path || args?.file_path;
  const text = renderToolResult(result);
  if (!filePath || !text || !/^[@+\- ]/m.test(text)) return null;
  const lines = [];
  let adds = 0, dels = 0;
  const hunks = [];
  let hunk = null;
  for (const raw of text.split("\n")) {
    if (raw.startsWith("@@")) {
      hunk = { header: raw, lines: [] };
      hunks.push(hunk);
      continue;
    }
    const sign = raw.startsWith("+") ? "+" : raw.startsWith("-") ? "-" : " ";
    if (sign === "+") adds++; else if (sign === "-") dels++;
    const line = { sign, text: raw.replace(/^[+\- ]/, "") };
    (hunk ? hunk.lines : lines).push(line);
  }
  if (!hunks.length && lines.length) hunks.push({ header: "", lines });
  if (!hunks.length) return null;
  return { path: filePath, adds, dels, hunks };
}

function assistantErrorMessage(message) {
  if (!message || message.role !== "assistant") return "";
  if (message.stopReason !== "error" && message.stopReason !== "aborted" && !message.errorMessage) return "";
  return message.errorMessage || contentText(message.content);
}

function turnErrorMessage(error) {
  const raw = typeof error === "string"
    ? error
    : error?.errorMessage || error?.message || error?.code || contentText(error?.content);
  return publicError(raw || "Service unavailable.");
}

function contentText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(c => c?.text ?? "").join("");
  return "";
}

function contentImages(content) {
  if (!Array.isArray(content)) return [];
  return content
    .filter(c => c?.type === "image" && typeof c.data === "string" && typeof c.mimeType === "string")
    .map(c => ({ type: "image", data: c.data, mimeType: c.mimeType }));
}
