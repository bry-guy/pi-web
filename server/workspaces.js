// Git context discovery plus the small set of explicit branch operations exposed
// by the web UI. Session state is still path-based; Git is never inferred from a
// stale session branch binding.
import { createHash } from "node:crypto";
import { execFile, execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";
import { slug } from "./config.js";
import { gitCredentialEnvironment } from "./git-credentials.js";
import { parseStatusV2, parseWorktreeRecords } from "./git-parsers.js";

export const MAIN_BRANCH = "main";

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

const execFileAsync = promisify(execFile);

async function gitReadAsync(cwd, ...args) {
  const child = execFileAsync("git", args, { cwd, encoding: "utf8" });
  child.child.stdin?.end();
  const { stdout } = await child;
  return stdout;
}

export function currentBranch(dir) {
  try { return git(dir, "symbolic-ref", "--quiet", "--short", "HEAD").trim() || null; } catch { return null; }
}

export async function currentBranchAsync(dir) {
  try { return (await gitReadAsync(dir, "symbolic-ref", "--quiet", "--short", "HEAD")).trim() || null; } catch { return null; }
}

export async function currentHeadAsync(dir) {
  try { return (await gitReadAsync(dir, "rev-parse", "HEAD")).trim() || null; } catch { return null; }
}

function gitFailure(code, error, fallback = code) {
  return Object.assign(new Error(code), {
    code,
    detail: String(error?.stderr || error?.stdout || error?.message || fallback).trim().slice(0, 1200),
  });
}

export async function validateBranchNameAsync(value) {
  const branch = String(value || "").trim();
  if (!branch || branch.startsWith("-") || branch.includes("..") || branch.endsWith("/")) {
    throw Object.assign(new Error("bad_branch"), { code: "bad_branch" });
  }
  try { await gitReadAsync(process.cwd(), "check-ref-format", "--branch", branch); }
  catch (error) { throw gitFailure("bad_branch", error, "Invalid branch name"); }
  return branch;
}

export function defaultBranch(repoPath, localBranches = listBranches(repoPath), current = currentBranch(repoPath)) {
  let remoteHead = null;
  try {
    const symbolic = git(repoPath, "symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD").trim();
    remoteHead = symbolic.replace(/^origin\//, "") || null;
  } catch { /* origin/HEAD is optional */ }
  const candidates = [remoteHead, current === "main" || current === "master" ? current : null, "main", "master", current];
  return candidates.find(branch => branch && localBranches.includes(branch)) || current || MAIN_BRANCH;
}

export async function defaultBranchAsync(repoPath, localBranches, current) {
  if (localBranches === undefined) localBranches = await listBranchesAsync(repoPath);
  if (current === undefined) current = await currentBranchAsync(repoPath);
  let remoteHead = null;
  try {
    const symbolic = (await gitReadAsync(repoPath, "symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD")).trim();
    remoteHead = symbolic.replace(/^origin\//, "") || null;
  } catch {}
  const candidates = [remoteHead, current === "main" || current === "master" ? current : null, "main", "master", current];
  return candidates.find(branch => branch && localBranches.includes(branch)) || current || MAIN_BRANCH;
}

export async function branchUpstreamAsync(repoPath, branch = null) {
  branch ||= await defaultBranchAsync(repoPath);
  try {
    return (await gitReadAsync(repoPath, "rev-parse", "--abbrev-ref", "--symbolic-full-name", `${branch}@{upstream}`)).trim() || null;
  } catch { return null; }
}

// Put the primary checkout on the repository's default branch and, when it has
// an upstream, fast-forward it after fetching. Callers use this at
// branch-creation and merge boundaries, never as an implicit session-open side
// effect.
function runGitProcess(cwd, args, report, env = gitCredentialEnvironment()) {
  return new Promise((resolve, reject) => {
    const command = `git ${args.join(" ")}`;
    const startedAt = Date.now();
    report?.({ type: "process_start", phase: "git", command, cwd, message: `Running ${command}.` });
    const child = spawn("git", args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    child.stdout.on("data", chunk => {
      const value = String(chunk);
      stdout += value;
      report?.({ type: "process_output", phase: "git", command, cwd, stream: "stdout", output: value });
    });
    child.stderr.on("data", chunk => {
      const value = String(chunk);
      stderr += value;
      report?.({ type: "process_output", phase: "git", command, cwd, stream: "stderr", output: value });
    });
    child.on("error", error => {
      if (settled) return;
      settled = true;
      report?.({ type: "process_end", phase: "git", command, cwd, stream: "stderr", output: stderr || error.message, exit: 1, durationMs: Date.now() - startedAt, message: `${command} failed.` });
      reject(Object.assign(error, { stderr, stdout, status: 1 }));
    });
    child.on("close", code => {
      if (settled) return;
      settled = true;
      const exit = typeof code === "number" ? code : 1;
      report?.({ type: "process_end", phase: "git", command, cwd, stream: exit === 0 ? "stdout" : "stderr", output: exit === 0 ? stdout : stderr || stdout, exit, durationMs: Date.now() - startedAt, message: exit === 0 ? `${command} completed.` : `${command} failed.` });
      if (exit === 0) resolve(stdout);
      else reject(Object.assign(new Error(`${command} failed`), { stderr, stdout, status: exit }));
    });
  });
}

export async function fetchRepositoryAsync(repoPath, { report = null } = {}) {
  const args = ["fetch", "--all", "--prune"];
  try {
    const stdout = await runGitProcess(repoPath, args, report);
    return { command: `git ${args.join(" ")}`, stdout, stderr: "", fetched: true };
  } catch (error) {
    throw gitFailure("git_fetch_failed", error, "Git fetch failed");
  }
}

async function refHeadAsync(workspacePath, ref) {
  try { return (await gitReadAsync(workspacePath, "rev-parse", "--verify", ref)).trim() || null; } catch { return null; }
}

export async function pushPreviewAsync(workspacePath, { limit = 100 } = {}) {
  const branch = await currentBranchAsync(workspacePath);
  if (!branch) throw Object.assign(new Error("detached_head"), { code: "detached_head" });
  const configuredUpstream = await branchUpstreamAsync(workspacePath, branch);
  const upstream = configuredUpstream || `origin/${branch}`;
  const remote = upstream.split("/", 1)[0];
  const candidates = [configuredUpstream, await remoteBranchForLocalAsync(workspacePath, branch), `${remote}/${await defaultBranchAsync(workspacePath)}`];
  let baseRef;
  for (const ref of candidates) {
    if (ref && await refHeadAsync(workspacePath, ref)) { baseRef = ref; break; }
  }
  const head = await refHeadAsync(workspacePath, "HEAD");
  if (!head) throw Object.assign(new Error("push_preview_failed"), { code: "push_preview_failed" });
  const range = baseRef ? `${baseRef}..HEAD` : "HEAD";
  try {
    const commitCount = Number((await gitReadAsync(workspacePath, "rev-list", "--count", range)).trim()) || 0;
    const commits = commitCount
      ? (await gitReadAsync(workspacePath, "log", "--no-decorate", "--format=%H%x00%h%x00%s", "-n", String(Math.max(1, limit)), range))
        .split("\n").filter(Boolean).map(line => {
          const [hash, shortHash, ...subject] = line.split("\0");
          return { hash, shortHash, subject: subject.join("\0") };
        })
      : [];
    return { branch, upstream, remote, head, baseRef, baseHead: baseRef ? await refHeadAsync(workspacePath, baseRef) : null, commitCount, commits, dirty: await isDirtyAsync(workspacePath) };
  } catch (error) { throw gitFailure("push_preview_failed", error); }
}

export async function pushWorkspaceAsync(workspacePath, { report = null } = {}) {
  const branch = await currentBranchAsync(workspacePath);
  if (!branch) throw Object.assign(new Error("detached_head"), { code: "detached_head" });
  try {
    const upstream = await branchUpstreamAsync(workspacePath, branch);
    const args = upstream ? ["push"] : ["push", "-u", "origin", branch];
    return { branch, upstream: upstream || `origin/${branch}`, command: `git ${args.join(" ")}`, stdout: await runGitProcess(workspacePath, args, report), stderr: "" };
  } catch (error) { throw gitFailure("git_push_failed", error); }
}

export async function mergeBranchAsync(repoPath, branch, { report = null, beforeMerge = null } = {}) {
  await validateBranchNameAsync(branch);
  await beforeMerge?.();
  try {
    return await runGitProcess(repoPath, ["merge", "--no-ff", "--no-edit", branch], report, process.env);
  } catch (error) {
    try { await gitReadAsync(repoPath, "merge", "--abort"); } catch {}
    throw gitFailure("merge_conflict", error);
  }
}

export async function deleteLocalBranchAsync(repoPath, branch, primaryBranch = null, beforeDelete = null) {
  primaryBranch ||= await defaultBranchAsync(repoPath);
  await validateBranchNameAsync(branch);
  if (branch === primaryBranch) throw Object.assign(new Error("cannot_delete_main"), { code: "cannot_delete_main" });
  await beforeDelete?.();
  try { return await gitReadAsync(repoPath, "branch", "-D", branch); }
  catch (error) { throw gitFailure("branch_delete_failed", error); }
}

export async function prepareMainAsync(repoPath, { fetch = true, primaryBranch = null, report = null, beforeUpdate = null } = {}) {
  primaryBranch ||= await defaultBranchAsync(repoPath);
  const external = (await listContextsAsync(repoPath, primaryBranch)).find(context => context.branch === primaryBranch && context.kind === "worktree");
  if (external) throw Object.assign(new Error("main_worktree_external"), { code: "main_worktree_external", workspacePath: external.path });
  const branch = await currentBranchAsync(repoPath);
  if (branch !== primaryBranch) {
    if (await isDirtyAsync(repoPath)) throw Object.assign(new Error("checkout_dirty"), { code: "checkout_dirty" });
    await beforeUpdate?.();
    try { await runGitProcess(repoPath, ["switch", primaryBranch], report); }
    catch (error) { throw gitFailure("git_switch_failed", error); }
  }
  const upstream = await branchUpstreamAsync(repoPath, primaryBranch);
  if (!upstream || !fetch) return { branch: primaryBranch, upstream, fetched: false, fastForwarded: false };
  if (await isDirtyAsync(repoPath)) throw Object.assign(new Error("checkout_dirty"), { code: "checkout_dirty" });
  const remote = upstream.split("/")[0];
  try { await runGitProcess(repoPath, ["fetch", "--prune", remote], report); }
  catch (error) { throw gitFailure("main_fetch_failed", error); }
  const before = await currentHeadAsync(repoPath);
  await beforeUpdate?.();
  try {
    await runGitProcess(repoPath, ["merge", "--ff-only", upstream], report);
    return { branch: primaryBranch, upstream, fetched: true, fastForwarded: before !== await currentHeadAsync(repoPath) };
  } catch (error) { throw gitFailure("main_not_fast_forwardable", error); }
}

// True when every commit on `branch` is already on `into`.
export async function branchMergedAsync(repoPath, branch, into) {
  try { await gitReadAsync(repoPath, "merge-base", "--is-ancestor", `refs/heads/${branch}`, `refs/heads/${into}`); return true; }
  catch { return false; }
}

export async function isDirtyAsync(dir) {
  try { return (await gitReadAsync(dir, "status", "--porcelain")).trim().length > 0; }
  catch (error) {
    throw Object.assign(new Error("git_status_unavailable"), {
      code: "git_status_unavailable",
      detail: String(error?.stderr || error?.message || "Git status unavailable").trim().slice(0, 400),
    });
  }
}

function commitDetails(dir, fallbackHash = null) {
  try {
    const [hash, shortHash, subject] = git(dir, "show", "-s", "--format=%H%x00%h%x00%s", "HEAD").trim().split(String.fromCharCode(0));
    return { hash: hash || fallbackHash, shortHash: shortHash || (hash || fallbackHash || "").slice(0, 8), subject: subject || "" };
  } catch {
    return fallbackHash ? { hash: fallbackHash, shortHash: fallbackHash.slice(0, 8), subject: "" } : null;
  }
}

export function contextId(repoPath, workspacePath) {
  const key = `${path.resolve(repoPath)}\0${path.resolve(workspacePath)}`;
  return `ctx_${createHash("sha256").update(key).digest("hex").slice(0, 20)}`;
}

export function listWorktreeRecords(repoPath) {
  return parseWorktreeRecords(git(repoPath, "worktree", "list", "--porcelain"))
    .map(record => ({ ...record, path: logicalWorktreePath(repoPath, record.path) }));
}

export async function listWorktreeRecordsAsync(repoPath) {
  return parseWorktreeRecords(await gitReadAsync(repoPath, "worktree", "list", "--porcelain"))
    .map(record => ({ ...record, path: logicalWorktreePath(repoPath, record.path) }));
}

// One `git status --porcelain=v2 --branch` read yields branch, HEAD, upstream,
// ahead/behind, and change counts; the sidebar snapshot calls this per worktree.
function snapshotStatus(dir) {
  return parseStatusV2(git(dir, "status", "--porcelain=v2", "--branch"));
}

function contextStatusResult({ repoPath, workspacePath, record, primaryBranch, snap, statusError, commit }) {
  const kind = path.resolve(workspacePath) === path.resolve(repoPath) ? "checkout" : "worktree";
  if (!snap) {
    const branch = record?.branch || null;
    const externalMain = !!branch && branch === primaryBranch && kind === "worktree";
    return {
      branch, path: workspacePath, kind, dirty: null,
      upstream: null, ahead: null, behind: null,
      externalMain, protected: externalMain,
      id: contextId(repoPath, workspacePath),
      head: record?.head || null,
      commit: null,
      statusDetails: null,
      detached: record?.detached ?? !branch,
      primaryBranch,
      status: "unknown",
      statusError,
    };
  }
  const branch = snap.branch || (snap.head ? null : record?.branch) || null;
  const externalMain = !!branch && branch === primaryBranch && kind === "worktree";
  const head = snap.head || record?.head || null;
  const dirty = snap.details.total > 0;
  return {
    branch, path: workspacePath, kind, dirty,
    upstream: snap.upstream, ahead: snap.ahead, behind: snap.behind,
    externalMain, protected: externalMain,
    id: contextId(repoPath, workspacePath),
    head,
    commit,
    statusDetails: snap.details,
    detached: !branch,
    primaryBranch,
    status: dirty ? "dirty" : "clean",
    statusError: null,
  };
}

export function contextStatus({ repoPath, workspacePath, record = null, primaryBranch = defaultBranch(repoPath) }) {
  let snap = null;
  let statusError = null;
  try { snap = snapshotStatus(workspacePath); }
  catch (error) { statusError = String(error?.stderr || error?.message || "Git status unavailable").trim().slice(0, 400); }
  const head = snap?.head || record?.head || null;
  const commit = snap ? commitDetails(workspacePath, head) : null;
  return contextStatusResult({ repoPath, workspacePath, record, primaryBranch, snap, statusError, commit });
}

async function commitDetailsAsync(dir, fallbackHash = null) {
  try {
    const [hash, shortHash, subject] = (await gitReadAsync(dir, "show", "-s", "--format=%H%x00%h%x00%s", "HEAD")).trim().split(String.fromCharCode(0));
    return { hash: hash || fallbackHash, shortHash: shortHash || (hash || fallbackHash || "").slice(0, 8), subject: subject || "" };
  } catch {
    return fallbackHash ? { hash: fallbackHash, shortHash: fallbackHash.slice(0, 8), subject: "" } : null;
  }
}

export async function contextStatusAsync({ repoPath, workspacePath, record = null, primaryBranch }) {
  if (primaryBranch === undefined) primaryBranch = await defaultBranchAsync(repoPath);
  let snap = null;
  let statusError = null;
  try { snap = parseStatusV2(await gitReadAsync(workspacePath, "status", "--porcelain=v2", "--branch")); }
  catch (error) { statusError = String(error?.stderr || error?.message || "Git status unavailable").trim().slice(0, 400); }
  const head = snap?.head || record?.head || null;
  const commit = snap ? await commitDetailsAsync(workspacePath, head) : null;
  return contextStatusResult({ repoPath, workspacePath, record, primaryBranch, snap, statusError, commit });
}

export function listContexts(repoPath, primaryBranch = defaultBranch(repoPath)) {
  return listWorktreeRecords(repoPath).map(record => contextStatus({
    repoPath,
    workspacePath: record.path,
    record,
    primaryBranch,
  }));
}

export async function listContextsAsync(repoPath, primaryBranch) {
  if (primaryBranch === undefined) primaryBranch = await defaultBranchAsync(repoPath);
  const records = await listWorktreeRecordsAsync(repoPath);
  return Promise.all(records.map(record => contextStatusAsync({
    repoPath,
    workspacePath: record.path,
    record,
    primaryBranch,
  })));
}

export async function pullWorkspaceAsync(workspacePath, { report = null } = {}) {
  try {
    return { stdout: await runGitProcess(workspacePath, ["pull", "--ff-only"], report), stderr: "" };
  } catch (error) {
    throw Object.assign(new Error("git_pull_failed"), {
      code: "git_pull_failed",
      detail: String(error.stderr || error.stdout || error.message || "git pull failed").trim().slice(0, 1000),
    });
  }
}

export function listBranches(repoPath) {
  try {
    return git(repoPath, "branch", "--format=%(refname:short)").split("\n").map(s => s.trim()).filter(Boolean);
  } catch { return []; }
}

export async function listBranchesAsync(repoPath) {
  try {
    return (await gitReadAsync(repoPath, "branch", "--format=%(refname:short)")).split("\n").map(s => s.trim()).filter(Boolean);
  } catch { return []; }
}

export async function listRemoteBranchesAsync(repoPath) {
  try {
    return (await gitReadAsync(repoPath, "branch", "--remotes", "--format=%(refname)"))
      .split("\n")
      // Full refnames: some git versions shorten refs/remotes/origin/HEAD to a bare "origin", which is not a branch.
      .map(s => s.trim().replace(/^refs\/remotes\//, ""))
      .filter(branch => branch && !branch.endsWith("/HEAD"));
  } catch { return []; }
}

export function localBranchForRemote(remoteBranch) {
  const value = String(remoteBranch || "").trim();
  const slash = value.indexOf("/");
  return slash >= 0 ? value.slice(slash + 1) : value;
}

export async function remoteBranchForLocalAsync(repoPath, branch) {
  const local = String(branch || "").trim();
  if (!local) return null;
  return (await listRemoteBranchesAsync(repoPath)).find(remote => localBranchForRemote(remote) === local) || null;
}

// Git reports canonical paths on macOS (for example /private/var/... even when
// the caller used /var/...). Keep the path spelling supplied by the caller so
// configured project paths, session cwd values, and discovered worktrees still
// compare equal across platforms.
function logicalWorktreePath(repoPath, discoveredPath) {
  const logicalRepo = path.resolve(repoPath);
  try {
    // On macOS /var is a symlink to /private/var. Git reports the real spelling
    // even for worktrees outside the repository, so find the highest aliased
    // ancestor and translate any discovered path beneath it back to the user's
    // logical spelling.
    let logicalAlias = null;
    let realAlias = null;
    for (let current = logicalRepo; ; current = path.dirname(current)) {
      const real = fs.realpathSync(current);
      if (real !== current) { logicalAlias = current; realAlias = real; }
      const parent = path.dirname(current);
      if (parent === current) break;
    }
    if (!logicalAlias) return discoveredPath;
    const realPath = fs.realpathSync(discoveredPath);
    const relative = path.relative(realAlias, realPath);
    if (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`)) {
      return path.join(logicalAlias, relative);
    }
  } catch { /* keep Git's path when it cannot be resolved */ }
  return discoveredPath;
}

function worktreePathFor(root, projectId, branch) {
  const base = path.join(root, projectId, slug(branch).replace(/\//g, "__"));
  if (!fs.existsSync(base)) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base}-${n}`;
    if (!fs.existsSync(candidate)) return candidate;
  }
}

// Ensure a workspace (worktree) exists for `branch`; create a new branch from
// `fromRef` when it does not exist. The main branch remains checkout-only.
// Existing branch-only checkouts are observed and reused rather than moved.
export async function ensureWorkspaceAsync({ repoPath, worktreeRoot, projectId, branch, fromRef, primaryBranch, report = null, beforeCreate = null }) {
  primaryBranch ??= await defaultBranchAsync(repoPath);
  branch = await validateBranchNameAsync(branch);
  if (branch === primaryBranch) throw Object.assign(new Error("main_worktree_forbidden"), { code: "main_worktree_forbidden" });
  const existing = Object.fromEntries((await listContextsAsync(repoPath)).filter(context => context.branch).map(context => [context.branch, context.path]));
  if (existing[branch]) return existing[branch];
  const wt = worktreePathFor(worktreeRoot, projectId, branch);
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  const branches = await listBranchesAsync(repoPath);
  const args = branches.includes(branch)
    ? ["worktree", "add", wt, branch]
    : ["worktree", "add", "-b", branch, wt, fromRef || "HEAD"];
  await beforeCreate?.();
  await runGitProcess(repoPath, args, report, process.env);
  return wt;
}

export async function removeWorkspaceAsync({ repoPath, workspacePath, force = false, primaryBranch = null, beforeRemove = null }) {
  primaryBranch ||= await defaultBranchAsync(repoPath);
  const branch = await currentBranchAsync(workspacePath);
  if (branch === primaryBranch && path.resolve(workspacePath) !== path.resolve(repoPath)) {
    throw Object.assign(new Error("main_worktree_external"), { code: "main_worktree_external" });
  }
  if (!force && await isDirtyAsync(workspacePath)) throw Object.assign(new Error("workspace_dirty"), { code: "workspace_dirty" });
  await beforeRemove?.();
  const args = ["worktree", "remove"];
  if (force) args.push("--force");
  await gitReadAsync(repoPath, ...args, workspacePath.replace(/\/$/, ""));
}

// File tree for the panel: directories-first, alphabetical, with stable
// relative paths for file selection. Git metadata and dependency trees stay
// hidden; repository dotfiles remain visible because this is a full explorer.
// Folders first; within folders and within files, dot-names (.github, .env) come first.
export const compareTreeNodes = (a, b) => (!!b.c - !!a.c) || (dotName(b) - dotName(a)) || a.n.localeCompare(b.n);
const dotName = node => (node.n.startsWith(".") ? 1 : 0);

export function fileTree(dir) {
  const walk = (d, prefix = "") => {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return []; }
    return entries
      .filter(e => (e.isDirectory() || e.isFile()) && e.name !== ".git" && e.name !== "node_modules")
      .map(e => {
        const relative = prefix ? `${prefix}/${e.name}` : e.name;
        return e.isDirectory()
          ? { n: e.name, p: relative, c: walk(path.join(d, e.name), relative) }
          : { n: e.name, p: relative };
      })
      .sort(compareTreeNodes);
  };
  return walk(dir);
}

export async function fileTreeAsync(dir) {
  const walk = async (d, prefix = "") => {
    let entries;
    try { entries = await fs.promises.readdir(d, { withFileTypes: true }); } catch { return []; }
    const visible = entries.filter(e => (e.isDirectory() || e.isFile()) && e.name !== ".git" && e.name !== "node_modules");
    const nodes = await Promise.all(visible.map(async e => {
      const relative = prefix ? `${prefix}/${e.name}` : e.name;
      return e.isDirectory()
        ? { n: e.name, p: relative, c: await walk(path.join(d, e.name), relative) }
        : { n: e.name, p: relative };
    }));
    return nodes.sort(compareTreeNodes);
  };
  return walk(dir);
}
