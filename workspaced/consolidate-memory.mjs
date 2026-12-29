// One-shot memory consolidation entrypoint run inside a dedicated OpenShell consolidator sandbox
// (ws-<name> PVC /memory mounted RW, fed model provider attached, zero cluster/app/GitHub access).
// Runs @bry-guy/pi-canonical-memory consolidate(), commits canonical/archive updates to a local
// git repository inside the memory directory, and writes one JSON summary line to stdout.
import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { consolidate } from "@bry-guy/pi-canonical-memory/consolidate";
import { streamSimple as streamGoogleInteractions } from "@earendil-works/pi-ai/api/google-interactions";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import { classifyProviderError } from "./consolidate-tiers.js";

const exec = promisify(execFile);
const DEFAULT_ANTHROPIC_MODEL = "claude-sonnet-5-5";
const DEFAULT_GOOGLE_MODEL = "gemini-4-hydrogen";
const DEFAULT_API_URL = "https://api.anthropic.com/v1/messages";

function normalizeModel(model, fallback = DEFAULT_ANTHROPIC_MODEL) {
  const trimmed = String(model || fallback).trim();
  return trimmed.includes("/") ? trimmed.slice(trimmed.indexOf("/") + 1) : trimmed;
}

function readPlaceholderMap(env = process.env) {
  if (!env.PI_MODEL_PLACEHOLDERS_FILE) return {};
  try {
    const parsed = JSON.parse(readFileSync(env.PI_MODEL_PLACEHOLDERS_FILE, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function resolveConsolidationProvider(env = process.env) {
  const explicit = String(env.PI_CANONICAL_MEMORY_PROVIDER || "").trim().toLowerCase();
  if (explicit === "google-ai-ultra" || explicit === "anthropic") return explicit;
  const rawModel = String(env.PI_CANONICAL_MEMORY_MODEL || "").trim();
  if (rawModel.startsWith("google-ai-ultra/") || /^gemini-/i.test(rawModel)) return "google-ai-ultra";
  if (rawModel.startsWith("anthropic/") || /^claude-/i.test(rawModel)) return "anthropic";
  const placeholders = readPlaceholderMap(env);
  if (typeof placeholders["google-ai-ultra"] === "string" && placeholders["google-ai-ultra"].trim() && !placeholders.anthropic?.trim()) {
    return "google-ai-ultra";
  }
  if (env.OPENSHELL_GOOGLE_AI_ULTRA_PLACEHOLDER?.trim() && !env.OPENSHELL_ANTHROPIC_PLACEHOLDER?.trim() && !env.ANTHROPIC_API_KEY?.trim()) {
    return "google-ai-ultra";
  }
  return "anthropic";
}

function readToken(provider = "anthropic", env = process.env) {
  const placeholders = readPlaceholderMap(env);
  if (typeof placeholders[provider] === "string" && placeholders[provider].trim()) {
    return placeholders[provider].trim();
  }
  if (provider === "google-ai-ultra") {
    return String(env.OPENSHELL_GOOGLE_AI_ULTRA_PLACEHOLDER || "").trim();
  }
  if (env.PI_ANTHROPIC_PLACEHOLDER_FILE) {
    try {
      const fromFile = readFileSync(env.PI_ANTHROPIC_PLACEHOLDER_FILE, "utf8").trim();
      if (fromFile) return fromFile;
    } catch { /* fall back to env */ }
  }
  return String(env.OPENSHELL_ANTHROPIC_PLACEHOLDER || env.ANTHROPIC_API_KEY || "").trim();
}

export function createAnthropicCompleter({
  token,
  model = DEFAULT_ANTHROPIC_MODEL,
  apiUrl = DEFAULT_API_URL,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!token) throw new Error("missing Anthropic token/placeholder (OPENSHELL_ANTHROPIC_PLACEHOLDER)");
  const resolvedModel = normalizeModel(model, DEFAULT_ANTHROPIC_MODEL);
  return async (prompt, signal) => {
    const res = await fetchImpl(apiUrl, {
      method: "POST",
      signal,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "oauth-2025-04-20",
      },
      body: JSON.stringify({
        model: resolvedModel,
        max_tokens: 8192,
        messages: [{ role: "user", content: prompt }],
      }),
    });
    if (!res.ok) {
      const detail = (await res.text().catch(() => "")).slice(0, 400);
      throw new Error(`Anthropic API answered ${res.status}: ${detail}`);
    }
    const body = await res.json();
    const text = (body.content || [])
      .filter(block => block?.type === "text" && typeof block.text === "string")
      .map(block => block.text)
      .join("\n")
      .trim();
    if (!text) throw new Error("Anthropic API returned no text content");
    return text;
  };
}

export function createGoogleAiUltraCompleter({
  token,
  model = DEFAULT_GOOGLE_MODEL,
  baseUrl = null,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!token) throw new Error("missing Google AI Ultra token/placeholder (OPENSHELL_GOOGLE_AI_ULTRA_PLACEHOLDER)");
  const requestedId = normalizeModel(model, DEFAULT_GOOGLE_MODEL);
  const builtin = getBuiltinModel("google-ai-ultra", requestedId) || getBuiltinModel("google-ai-ultra", DEFAULT_GOOGLE_MODEL);
  const resolved = baseUrl ? { ...builtin, baseUrl } : builtin;
  return async (prompt, signal) => {
    const eventStream = streamGoogleInteractions(
      resolved,
      { messages: [{ role: "user", content: prompt, timestamp: Date.now() }] },
      {
        headers: { authorization: `Bearer ${token}` },
        fetch: fetchImpl,
        signal,
      },
    );
    const msg = await eventStream.result();
    if (msg.stopReason === "error") {
      throw new Error(`Google AI Ultra API error: ${msg.errorMessage || "unknown error"}`);
    }
    const text = (msg.content || [])
      .filter(block => block?.type === "text" && typeof block.text === "string")
      .map(block => block.text)
      .join("\n")
      .trim();
    if (!text) throw new Error("Google AI Ultra API returned no text content");
    return text;
  };
}

/** Ensures a local git repo exists in `dir` and commits any post-consolidation changes locally. */
export async function commitMemoryRepo(dir, { notesCount = 0 } = {}) {
  const git = (args) => exec("git", args, { cwd: dir });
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

function defaultModelForProvider(provider) {
  return provider === "google-ai-ultra" ? DEFAULT_GOOGLE_MODEL : DEFAULT_ANTHROPIC_MODEL;
}

export function parseConsolidationCandidates(env = process.env) {
  const raw = String(env.PI_CANONICAL_MEMORY_CANDIDATES || "").trim();
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const cleaned = parsed
          .filter(c => c && (c.provider === "anthropic" || c.provider === "google-ai-ultra"))
          .map(c => ({
            provider: c.provider,
            model: normalizeModel(c.model, defaultModelForProvider(c.provider)),
          }));
        if (cleaned.length > 0) return cleaned;
      }
    } catch { /* fall back to single-provider env vars */ }
  }
  const provider = resolveConsolidationProvider(env);
  return [{
    provider,
    model: normalizeModel(env.PI_CANONICAL_MEMORY_MODEL, defaultModelForProvider(provider)),
  }];
}

function buildProviderCompleter({ provider, model, env, fetchImpl }) {
  if (provider === "google-ai-ultra") {
    return createGoogleAiUltraCompleter({
      token: readToken("google-ai-ultra", env),
      model,
      baseUrl: env.PI_CANONICAL_MEMORY_API_URL || null,
      fetchImpl,
    });
  }
  return createAnthropicCompleter({
    token: readToken("anthropic", env),
    model,
    apiUrl: env.PI_CANONICAL_MEMORY_API_URL || DEFAULT_API_URL,
    fetchImpl,
  });
}

function defaultSleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export async function runConsolidateMemory({
  dir = process.env.PI_CANONICAL_MEMORY_DIR || "/data/memory",
  env = process.env,
  fetchImpl = globalThis.fetch,
  complete = null,
  sleepImpl = defaultSleep,
  maxCoreLines = Number(env.PI_CANONICAL_MEMORY_MAX_CORE_LINES || 150),
} = {}) {
  const candidates = parseConsolidationCandidates(env);
  const failedAttempts = [];
  let activeIndex = 0;

  let activeEntry = candidates[0] || null;

  let completer = complete;
  if (!completer) {
    const built = [];
    for (const candidate of candidates) {
      try {
        built.push({
          ...candidate,
          fn: buildProviderCompleter({ provider: candidate.provider, model: candidate.model, env, fetchImpl }),
        });
      } catch (err) {
        failedAttempts.push({
          provider: candidate.provider,
          model: candidate.model,
          status: 401,
          kind: "auth",
          message: err?.message || String(err),
        });
      }
    }
    if (built.length === 0) {
      throw new Error(failedAttempts[0]?.message || "no consolidation model credentials available");
    }
    activeEntry = built[0];

    const singleCandidateMode = built.length === 1;
    completer = async (prompt, signal) => {
      let lastError = null;
      for (let i = activeIndex; i < built.length; i += 1) {
        const entry = built[i];
        const maxAttempts = singleCandidateMode ? 2 : 1;
        for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
          try {
            const out = await entry.fn(prompt, signal);
            activeIndex = i;
            activeEntry = entry;
            return out;
          } catch (err) {
            if (signal?.aborted || err?.name === "AbortError") throw err;
            lastError = err;
            const message = err?.message || String(err);
            const cls = classifyProviderError(message);
            if (!cls.failover) throw err;
            failedAttempts.push({
              provider: entry.provider,
              model: entry.model,
              status: cls.status,
              kind: cls.kind,
              message: message.slice(0, 300),
            });
            if (singleCandidateMode && attempt + 1 < maxAttempts && (cls.kind === "rate_limit" || cls.kind === "overload")) {
              const jitterMs = 250 + Math.floor(Math.random() * 250);
              await sleepImpl(jitterMs);
              continue;
            }
            break;
          }
        }
      }
      throw lastError || new Error("all consolidation model candidates failed");
    };
  }

  const result = await consolidate(dir, { complete: completer, maxCoreLines });
  const gitResult = result.consolidated > 0
    ? await commitMemoryRepo(dir, { notesCount: result.archived?.length || result.consolidated })
    : { committed: false, commitSha: null };
  const output = { ...result, ...gitResult };
  if (activeEntry) {
    output.provider = activeEntry.provider;
    output.model = activeEntry.model;
  }
  if (failedAttempts.length) output.failedAttempts = failedAttempts;
  return output;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const out = await runConsolidateMemory();
    process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch (error) {
    process.stderr.write(`${error?.message || String(error)}\n`);
    process.exit(1);
  }
}
