// One-shot memory consolidation entrypoint run inside a dedicated OpenShell consolidator sandbox
// (ws-<name> PVC /memory mounted RW, MODEL_PROVIDER attached, zero cluster/app/GitHub access).
// Runs @bry-guy/pi-canonical-memory consolidate(), commits canonical/archive updates to a local
// git repository inside the memory directory, and writes one JSON summary line to stdout.
import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { consolidate } from "@bry-guy/pi-canonical-memory/consolidate";

const exec = promisify(execFile);
const DEFAULT_MODEL = "claude-sonnet-4-5";
const DEFAULT_API_URL = "https://api.anthropic.com/v1/messages";

function normalizeModel(model) {
  const trimmed = String(model || DEFAULT_MODEL).trim();
  return trimmed.includes("/") ? trimmed.slice(trimmed.indexOf("/") + 1) : trimmed;
}

function readToken(env = process.env) {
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
  model = DEFAULT_MODEL,
  apiUrl = DEFAULT_API_URL,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!token) throw new Error("missing Anthropic token/placeholder (OPENSHELL_ANTHROPIC_PLACEHOLDER)");
  const resolvedModel = normalizeModel(model);
  return async ({ systemPrompt, userPrompt }) => {
    const res = await fetchImpl(apiUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "oauth-2025-04-20",
      },
      body: JSON.stringify({
        model: resolvedModel,
        max_tokens: 8192,
        system: systemPrompt,
        messages: [{ role: "user", content: userPrompt }],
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

export async function runConsolidateMemory({
  dir = process.env.PI_CANONICAL_MEMORY_DIR || "/data/memory",
  env = process.env,
  fetchImpl = globalThis.fetch,
  complete = null,
  maxCoreLines = Number(env.PI_CANONICAL_MEMORY_MAX_CORE_LINES || 150),
} = {}) {
  const completer = complete || createAnthropicCompleter({
    token: readToken(env),
    model: env.PI_CANONICAL_MEMORY_MODEL || DEFAULT_MODEL,
    apiUrl: env.PI_CANONICAL_MEMORY_API_URL || DEFAULT_API_URL,
    fetchImpl,
  });
  const result = await consolidate(dir, { complete: completer, maxCoreLines });
  const gitResult = result.consolidated
    ? await commitMemoryRepo(dir, { notesCount: result.archivedNotes?.length || 0 })
    : { committed: false, commitSha: null };
  return { ...result, ...gitResult };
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
