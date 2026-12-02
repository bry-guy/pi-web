import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import * as ws from "../server/workspaces.js";
import { createWorkspaceFixture } from "./helpers/workspace-fixture.js";

let fixture;
let featureWorktree;

before(async () => {
  fixture = createWorkspaceFixture();
  featureWorktree = await ws.ensureWorkspaceAsync({ repoPath: fixture.repo, worktreeRoot: fixture.wtRoot, projectId: "p1", branch: "feat/x" });
});

after(() => {
  fixture?.close();
  fixture = undefined;
  featureWorktree = undefined;
});

test("main is checkout-only and external main worktrees are protected", async () => {
  await assert.rejects(ws.ensureWorkspaceAsync({ repoPath: fixture.repo, worktreeRoot: fixture.wtRoot, projectId: "p1", branch: "main" }), error => error?.code === "main_worktree_forbidden");

  fixture.git(fixture.repo, "switch", "-c", "checkout-away");
  const external = path.join(fixture.tmp, "external-main");
  fixture.git(fixture.repo, "worktree", "add", external, "main");
  assert.equal((await ws.contextStatusAsync({ repoPath: fixture.repo, workspacePath: external, primaryBranch: "main" })).externalMain, true);
  await assert.rejects(ws.removeWorkspaceAsync({ repoPath: fixture.repo, workspacePath: external, force: true }), error => error?.code === "main_worktree_external");
  fixture.git(fixture.repo, "worktree", "remove", external);
  fixture.git(fixture.repo, "switch", "main");
  fixture.git(fixture.repo, "branch", "-D", "checkout-away");
});

test("git refuses the same branch in two worktrees (the invariant we lean on)", () => {
  assert.throws(() => fixture.git(fixture.repo, "worktree", "add", path.join(fixture.tmp, "dup"), "feat/x"));
});

test("removeWorkspaceAsync refuses dirty, force removes", async () => {
  fs.writeFileSync(path.join(featureWorktree, "untracked.txt"), "new file\n");
  await assert.rejects(ws.removeWorkspaceAsync({ repoPath: fixture.repo, workspacePath: featureWorktree }), /workspace_dirty/);
  await ws.removeWorkspaceAsync({ repoPath: fixture.repo, workspacePath: featureWorktree, force: true });
  assert.equal((await ws.listContextsAsync(fixture.repo)).some(context => context.branch === "feat/x"), false);
});
