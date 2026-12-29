// One-shot memory consolidation entrypoint run inside a dedicated OpenShell consolidator sandbox
// (ws-<name> PVC /memory mounted RW, fed model providers attached, zero cluster/app/GitHub access).
// Runs @bry-guy/pi-canonical-memory consolidate() on pi's model runtime, commits canonical/archive updates to a
// local git repository inside the memory directory, and writes one JSON summary line to stdout.
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { consolidate } from "@bry-guy/pi-canonical-memory/consolidate";
import { DefaultResourceLoader, ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import { checkAuthStatus } from "../server/extensions/agy-sign-in.js";
import { placeholderFetch, sandboxModelAuthFor, sandboxPlaceholders } from "../server/sandbox-models.js";
import { classifyProviderError, withHostPreference } from "./consolidate-tiers.js";

const exec = promisify(execFile);

/** Ensures a local git repo exists in `dir` and commits any post-consolidation changes locally. */
export async function commitMemoryRepo(dir, { notesCount = 0, execImpl = exec } = {}) {
  const safeDir = path.resolve(dir);
  const git = (args) => execImpl("git", ["-c", `safe.directory=${safeDir}`, ...args], { cwd: dir });
  if (!existsSync(path.join(dir, ".git"))) {
    await git(["init", "-q"]);
  }
  const ignorePath = path.join(dir, ".gitignore");
  if (!existsSync(ignorePath)) {
    writeFileSync(ignorePath, ".consolidate.lock\n.consolidate.lock.*\n*.tmp.*\n", "utf8");
  }
  await git(["add", "-A"]);
  const status = (await git(["status", "--porcelain"])).stdout.trim();
  if (!status) return { committed: false, commitSha: null };
  const message = notesCount > 0
    ? `consolidate: ${notesCount} note${notesCount === 1 ? "" : "s"}`
    : "consolidate: update canonical memory";
  await git(["-c", "user.name=pi-canonical-memory", "-c", "user.email=memory@pi.local", "commit", "-q", "-m", message]);
  const commitSha = (await git(["rev-parse", "HEAD"])).stdout.trim();
  return { committed: true, commitSha };
}

/** The models to try, in order. workspaced picks them (consolidate-tiers.js); each is { provider, model }. */
export function parseConsolidationCandidates(env = process.env) {
  const bare = (provider, model) => (model.startsWith(`${provider}/`) ? model.slice(provider.length + 1) : model);
  const raw = env.PI_CANONICAL_MEMORY_CANDIDATES
    ? JSON.parse(env.PI_CANONICAL_MEMORY_CANDIDATES)
    : [{ provider: env.PI_CANONICAL_MEMORY_PROVIDER, model: env.PI_CANONICAL_MEMORY_MODEL }];
  const candidates = raw.filter(c => c?.provider && c?.model).map(c => ({ provider: c.provider, model: bare(c.provider, c.model) }));
  if (!candidates.length) throw new Error("no consolidation model given");
  return candidates;
}

function findAntigravityBridgeExtension(env = process.env) {
  if (env.PI_CONSOLIDATE_BRIDGE_EXTENSION && existsSync(env.PI_CONSOLIDATE_BRIDGE_EXTENSION)) return env.PI_CONSOLIDATE_BRIDGE_EXTENSION;
  const base = env.PI_CONSOLIDATE_BRIDGE_DIR;
  if (!base) return null;
  for (const rel of [
    "github.com/bry-guy/pi-antigravity-bridge/packages/pi-antigravity-bridge/extensions/index.ts",
    "github.com/bry-guy/pi-antigravity-bridge/extensions/index.ts",
  ]) {
    const full = path.join(base, rel);
    if (existsSync(full)) return full;
  }
  return null;
}

async function prepareAntigravity(runtime, { env, agentDir, checkAgyAuth }) {
  const status = await checkAgyAuth().catch(() => ({ installed: false, signedIn: false, account: null }));
  if (!status.installed || !status.signedIn) {
    return { ok: false, reason: "not configured: antigravity is not signed in" };
  }
  const extPath = findAntigravityBridgeExtension(env);
  if (!extPath) return { ok: false, reason: "not configured: pi-antigravity-bridge is not installed" };
  const loader = new DefaultResourceLoader({
    cwd: process.cwd(),
    agentDir,
    settingsManager: SettingsManager.inMemory(),
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    additionalExtensionPaths: [extPath],
  });
  await loader.reload();
  const { runtime: extRuntime } = loader.getExtensions();
  for (const { name, config } of extRuntime.pendingProviderRegistrations) runtime.registerProvider(name, config);
  return { ok: true, reason: null };
}

/** One prompt to one model through pi, the same way a worker's turns reach it. */
function piCompleter(runtime, { provider, model: id }, fetch, agyStatus) {
  return async (prompt, signal) => {
    if (provider === "antigravity" && agyStatus && !agyStatus.ok) throw new Error(agyStatus.reason);
    const model = runtime.getModel(provider, id);
    if (!model) throw new Error(`unknown model ${provider}/${id}`);
    const messages = [{ role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() }];
    // maxRetries 0: the next model is a better retry than waiting on this one. sse: a WebSocket would bypass fetch.
    const reply = await runtime.streamSimple(withHostPreference(model), { messages }, { signal, fetch, maxRetries: 0, transport: "sse" }).result();
    if (reply.stopReason === "aborted") throw Object.assign(new Error("memory consolidation was aborted"), { name: "AbortError" });
    if (reply.stopReason === "error") throw new Error(reply.errorMessage || "unknown model error");
    const text = reply.content.filter(block => block.type === "text").map(block => block.text).join("\n").trim();
    if (!text) throw new Error(`${provider}/${id} returned no text`);
    return text;
  };
}

export async function runConsolidateMemory({
  dir = process.env.PI_CANONICAL_MEMORY_DIR || "/data/memory",
  env = process.env,
  fetchImpl = globalThis.fetch,
  sleepImpl = ms => new Promise(resolve => setTimeout(resolve, ms)),
  maxCoreLines = Number(env.PI_CANONICAL_MEMORY_MAX_CORE_LINES || 150),
  checkAgyAuth = checkAuthStatus,
} = {}) {
  const candidates = parseConsolidationCandidates(env);
  const failedAttempts = [];
  let active = 0;
  const authDir = mkdtempSync(path.join(tmpdir(), "consolidate-auth-"));
  try {
    const authPath = path.join(authDir, "auth.json");
    writeFileSync(authPath, JSON.stringify(sandboxModelAuthFor(Object.keys(sandboxPlaceholders(env)))), { mode: 0o600 });
    const runtime = await ModelRuntime.create({ authPath, modelsPath: null, refreshOnCreate: false });
    const agyStatus = candidates.some(c => c.provider === "antigravity")
      ? await prepareAntigravity(runtime, { env, agentDir: authDir, checkAgyAuth })
      : null;
    const fetch = placeholderFetch(fetchImpl, env);
    const maxAttempts = candidates.length === 1 ? 2 : 1;

    const complete = async (prompt, signal) => {
      for (; active < candidates.length; active += 1) {
        const candidate = candidates[active];
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          try {
            return await piCompleter(runtime, candidate, fetch, agyStatus)(prompt, signal);
          } catch (err) {
            if (signal?.aborted || err?.name === "AbortError") throw err;
            const message = err?.message || String(err);
            const { failover, kind, status } = classifyProviderError(message);
            failedAttempts.push({ ...candidate, status, kind, message: message.slice(0, 300) });
            if (!failover) throw err;
            if (attempt === maxAttempts || (kind !== "rate_limit" && kind !== "overload")) break;
            await sleepImpl(250 + Math.floor(Math.random() * 250));
          }
        }
      }
      throw new Error(`every consolidation model failed: ${failedAttempts.map(f => `${f.provider}/${f.model}: ${f.message}`).join("; ")}`);
    };

    const result = await consolidate(dir, { complete, maxCoreLines });
    const gitResult = result.consolidated > 0
      ? await commitMemoryRepo(dir, { notesCount: result.archived?.length || result.consolidated })
      : { committed: false, commitSha: null };
    return { ...result, ...gitResult, ...candidates[active], ...(failedAttempts.length ? { failedAttempts } : {}) };
  } catch (err) {
    throw Object.assign(err, { failedAttempts });
  } finally {
    rmSync(authDir, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // A failure is reported as JSON too: workspaced needs to know which models failed and why, to skip them next time.
  const out = await runConsolidateMemory().catch(error => ({ error: error?.message || String(error), failedAttempts: error?.failedAttempts || [] }));
  process.stdout.write(`${JSON.stringify(out)}\n`);
}
