import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { readFileTree, readFileTreeAsync, readFileView, readFileViewAsync } from "../server/file-explorer.js";
import { createRemoteWorkspaces } from "../server/remote-workspaces.js";
import { createLifecycle } from "../workspaced/lifecycle.js";

function initTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "piweb-srv-resp-"));
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "ignore" });
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "index.js"), "export const a = 1;\n");
  fs.writeFileSync(path.join(dir, ".gitignore"), "node_modules/\n");
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "src", "index.js"), "export const a = 2;\n");
  fs.writeFileSync(path.join(dir, "src", "new.js"), "export const b = 3;\n");
  return dir;
}

test("async file explorer matches sync output and leaves timers running", async () => {
  const dir = initTempRepo();
  try {
    const syncTree = readFileTree({ workspace: dir, repoPath: dir, target: "primary" });
    const asyncTree = await readFileTreeAsync({ workspace: dir, repoPath: dir, target: "primary" });
    assert.deepEqual(asyncTree, syncTree);

    const syncView = readFileView({ workspace: dir, repoPath: dir, path: "src/index.js", target: "primary" });
    const asyncView = await readFileViewAsync({ workspace: dir, repoPath: dir, path: "src/index.js", target: "primary" });
    assert.deepEqual(asyncView, syncView);

    const syncNew = readFileView({ workspace: dir, repoPath: dir, path: "src/new.js", target: "primary" });
    const asyncNew = await readFileViewAsync({ workspace: dir, repoPath: dir, path: "src/new.js", target: "primary" });
    assert.deepEqual(asyncNew, syncNew);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("remote-workspaces refresh() times out cleanly when workspaced hangs", async () => {
  let receivedSignal = null;
  const fetchImpl = (_url, init = {}) => new Promise((_resolve, reject) => {
    receivedSignal = init.signal || null;
    // AbortSignal.timeout() uses an unref'd timer in Node 22; keep the event loop alive while awaiting it.
    const keepAlive = setTimeout(() => reject(new Error("safety_timeout")), 2_000);
    init.signal?.addEventListener("abort", () => {
      clearTimeout(keepAlive);
      reject(init.signal.reason || new Error("aborted"));
    });
  });
  const remote = createRemoteWorkspaces({
    url: "http://127.0.0.1:9",
    hub: { emit() {}, currentSeq() { return 0; } },
    fetchImpl,
    listTimeoutMs: 60,
    callTimeoutMs: 80,
    modelAuthSyncMs: 0,
  });
  const t0 = Date.now();
  const state = await remote.refresh();
  const elapsed = Date.now() - t0;
  assert.deepEqual(state, { projects: [], chats: [], roles: [] });
  assert.ok(receivedSignal, "list() passes an abort signal");
  assert.ok(elapsed < 1000, `refresh() should time out fast, took ${elapsed}ms`);
});

test("workspaced lifecycle info() deduplicates concurrent provider.list() refreshes", async () => {
  let listCalls = 0;
  let releaseList;
  const provider = {
    list: () => {
      listCalls++;
      return new Promise(resolve => { releaseList = () => resolve([{ name: "w1", state: "running" }, { name: "w2", state: "sleeping" }]); });
    },
    upstream: () => null,
    scale: async () => {},
  };
  const lc = createLifecycle({ provider, cacheMs: 3_000, idleMs: 0, sweepMs: 0 });
  const pending = Promise.all([lc.info("w1"), lc.info("w2"), lc.info("w1"), lc.info("w2"), lc.info("w1")]);
  await new Promise(r => setTimeout(r, 10));
  assert.equal(listCalls, 1, "concurrent info() calls share one in-flight provider.list()");
  releaseList();
  const results = await pending;
  assert.equal(results[0]?.name, "w1");
  assert.equal(results[1]?.name, "w2");
  lc.stop?.();
});
