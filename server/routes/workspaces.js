import { readHistory } from "../workspace-history.js";
export function register(api, deps) {
  const { path, loadBindings, loadConfig, saveBindings, slug, worktreeTarget, sessionWorkspace, sessionsUsingWorkspaceAsync, findProjectByWorkspace, findProjectByWorkspaceAsync, returnSessionToMain, hub, ws, projectHooks, createOperationReporter, operationRequestId, assertRepositoryIdentity, err, withRepositoryAdmission, suggestedWorktreeBranch, bindSessionToContext, bindRehomedSession, primaryBranch, guardedWorkspaceSessions, sup } = deps;


  // The workspace's own record of what ran here (hooks, git operations, fork and switch).
  api.get("/sessions/:id/history", async c => {
    const cwd = await sessionWorkspace(c.req.param("id"), sup);
    if (!cwd) return err(c, 404, "no_workspace");
    return c.json({ entries: readHistory(cwd) });
  });

  api.post("/sessions/:id/pull", async c => {
    const id = c.req.param("id");
    const reporter = createOperationReporter({ id: operationRequestId(c), sessionId: id, kind: "pull", title: "Pull branch" });
    reporter.log({ type: "request", phase: "request", message: `POST /api/sessions/${id}/pull` });
    const initialCwd = await sessionWorkspace(id, sup);
    const initialFound = initialCwd && await findProjectByWorkspaceAsync(initialCwd);
    if (!initialFound) return err(c, 404, "no_project_for_session");
    reporter.bind(initialCwd);
    return withRepositoryAdmission(c, initialFound.project.repoPath, async identity => {
    const cwd = await sessionWorkspace(id, sup);
    const found = cwd && await findProjectByWorkspaceAsync(cwd);
    if (!found) return err(c, 404, "no_project_for_session");
    await assertRepositoryIdentity(identity, found.project.repoPath);
    await assertRepositoryIdentity(identity, cwd);
    try {
      const result = await ws.pullWorkspaceAsync(cwd);
      const branch = await ws.currentBranchAsync(cwd);
      hub.emit(id, "session_meta", { branch });
      const operation = reporter.finish({ status: "success", httpStatus: 200, message: "Pull completed." });
      return c.json({ ok: true, branch, workspacePath: cwd, ...result, operation });
    } catch (e) {
      reporter.log({ type: "error", message: String(e.detail || e.message || e.code) });
      const operation = reporter.finish({ status: "error", httpStatus: e.code === "git_pull_failed" ? 409 : 500, message: "Pull failed." });
      if (e.code === "git_pull_failed") return err(c, 409, e.code, { detail: e.detail, operation });
      throw e;
    }
    });
  });

  api.get("/sessions/:id/push-preview", async c => {
    const id = c.req.param("id");
    const cwd = await sessionWorkspace(id, sup);
    const found = cwd && findProjectByWorkspace(cwd);
    if (!found) return err(c, 404, "no_project_for_session");
    try { return c.json({ ok: true, workspacePath: cwd, ...ws.pushPreview(cwd) }); }
    catch (e) {
      const statuses = { detached_head: 409, push_preview_failed: 409 };
      if (statuses[e.code]) return err(c, statuses[e.code], e.code, { detail: e.detail });
      throw e;
    }
  });

  api.post("/sessions/:id/push", async c => {
    const id = c.req.param("id");
    const body = await c.req.json().catch(() => ({}));
    const reporter = createOperationReporter({ id: operationRequestId(c, body), sessionId: id, kind: "push", title: "Push branch" });
    reporter.log({ type: "request", phase: "request", message: `POST /api/sessions/${id}/push` });
    const initialCwd = await sessionWorkspace(id, sup);
    reporter.bind(initialCwd);
    const initialFound = initialCwd && await findProjectByWorkspaceAsync(initialCwd);
    if (!initialFound) return err(c, 404, "no_project_for_session");
    return withRepositoryAdmission(c, initialFound.project.repoPath, async identity => {
      const cwd = await sessionWorkspace(id, sup);
      const found = cwd && await findProjectByWorkspaceAsync(cwd);
      if (!found) return err(c, 404, "no_project_for_session");
      await assertRepositoryIdentity(identity, found.project.repoPath);
      await assertRepositoryIdentity(identity, cwd);
      try {
      const preview = await ws.pushPreviewAsync(cwd);
      await assertRepositoryIdentity(identity, found.project.repoPath);
      await assertRepositoryIdentity(identity, cwd);
      if (body.expectedHead && body.expectedHead !== preview.head) {
        const operation = reporter.finish({ status: "error", httpStatus: 409, message: "The branch changed after the push preview." });
        return err(c, 409, "push_preview_stale", { operation });
      }
      if (body.expectedBaseHead !== undefined && body.expectedBaseHead !== preview.baseHead) {
        const operation = reporter.finish({ status: "error", httpStatus: 409, message: "The remote branch changed after the push preview." });
        return err(c, 409, "push_preview_stale", { operation });
      }
      const result = await ws.pushWorkspaceAsync(cwd, { report: reporter.log });
      const branch = await ws.currentBranchAsync(cwd);
      hub.emit(id, "session_meta", { branch });
      const operation = reporter.finish({ httpStatus: 200, message: `Pushed ${result.branch} to ${result.upstream}.` });
      return c.json({ ok: true, branch, workspacePath: cwd, ...result, operation });
    } catch (e) {
      if (e?.repositoryAdmission) throw e;
      const statuses = { detached_head: 409, git_push_failed: 409, push_preview_failed: 409 };
      if (statuses[e.code]) {
        const operation = reporter.finish({ status: "error", httpStatus: statuses[e.code], message: e.detail || e.message || e.code });
        return err(c, statuses[e.code], e.code, { detail: e.detail, operation });
      }
      reporter.finish({ status: "error", httpStatus: 500, message: e.message || String(e) });
      throw e;
      }
    }, reporter);
  });

  api.post("/sessions/:id/merge-local", async c => {
    const id = c.req.param("id");
    const body = await c.req.json().catch(() => ({}));
    const reporter = createOperationReporter({ id: operationRequestId(c, body), sessionId: id, kind: "merge", title: "Merge branch" });
    reporter.log({ type: "request", phase: "request", message: `POST /api/sessions/${id}/merge-local` });
    const initialCwd = await sessionWorkspace(id, sup);
    reporter.bind(initialCwd);
    const initialFound = initialCwd && await findProjectByWorkspaceAsync(initialCwd);
    if (!initialFound) {
      const operation = reporter.finish({ status: "error", httpStatus: 404, message: "The session is not attached to a project." });
      return err(c, 404, "no_project_for_session", { operation });
    }
    return withRepositoryAdmission(c, initialFound.project.repoPath, async identity => {
      const cwd = await sessionWorkspace(id, sup);
      const found = cwd && await findProjectByWorkspaceAsync(cwd);
      if (!found) {
        const operation = reporter.finish({ status: "error", httpStatus: 404, message: "The session is not attached to a project." });
        return err(c, 404, "no_project_for_session", { operation });
      }
      await assertRepositoryIdentity(identity, found.project.repoPath);
      await assertRepositoryIdentity(identity, cwd);
      // The merge lands in the primary checkout, where the session returns.
      reporter.bind(found.project.repoPath);
      const branch = await ws.currentBranchAsync(cwd);
      const mainBranch = await ws.defaultBranchAsync(found.project.repoPath);
      if (!branch || branch === mainBranch) {
        const operation = reporter.finish({ status: "error", httpStatus: 400, message: "There is no branch to merge." });
        return err(c, 400, "nothing_to_merge", { operation });
      }
      let merged = false;
      try {
      const sourceStatus = await ws.contextStatusAsync({ repoPath: found.project.repoPath, workspacePath: cwd, primaryBranch: mainBranch });
      if (sourceStatus.dirty == null) {
        const operation = reporter.finish({ status: "error", httpStatus: 409, message: "Git status is unavailable." });
        return err(c, 409, "git_status_unavailable", { operation });
      }
      if (sourceStatus.dirty) {
        const operation = reporter.finish({ status: "error", httpStatus: 409, message: "The source workspace has uncommitted changes." });
        return err(c, 409, "workspace_dirty", { operation });
      }
      let affected = await sessionsUsingWorkspaceAsync(found.project, cwd, sup);
      if (affected.some(session => sup.isStreaming(session.id))) {
        const operation = reporter.finish({ status: "error", httpStatus: 409, message: "Stop active sessions before merging this branch." });
        return err(c, 409, "sessions_active", { operation });
      }
      let checkoutSessions = await sessionsUsingWorkspaceAsync(found.project, found.project.repoPath, sup);
      if (checkoutSessions.some(session => sup.isStreaming(session.id))) {
        const operation = reporter.finish({ status: "error", httpStatus: 409, message: "Stop active sessions in the primary checkout before merging." });
        return err(c, 409, "sessions_active", { operation });
      }
      const checkoutBranch = await ws.currentBranchAsync(found.project.repoPath);
      const validateMerge = async () => {
        const status = await ws.contextStatusAsync({ repoPath: found.project.repoPath, workspacePath: cwd, primaryBranch: mainBranch });
        if (status.dirty == null) throw Object.assign(new Error("git_status_unavailable"), { code: "git_status_unavailable" });
        if (status.dirty) throw Object.assign(new Error("workspace_dirty"), { code: "workspace_dirty" });
        if (await ws.isDirtyAsync(found.project.repoPath)) throw Object.assign(new Error("checkout_dirty"), { code: "checkout_dirty" });
        affected = await sessionsUsingWorkspaceAsync(found.project, cwd, sup);
        checkoutSessions = await sessionsUsingWorkspaceAsync(found.project, found.project.repoPath, sup);
        const latest = await sessionWorkspace(id, sup);
        if (!latest || path.resolve(latest) !== path.resolve(cwd)) throw Object.assign(new Error("repository_changed"), { code: "repository_changed" });
        if ([...affected, ...checkoutSessions].some(session => sup.isStreaming(session.id))) throw Object.assign(new Error("sessions_active"), { code: "sessions_active" });
      };
      if (await ws.isDirtyAsync(found.project.repoPath)) throw Object.assign(new Error("checkout_dirty"), { code: "checkout_dirty" });
      await validateMerge();
      await ws.prepareMainAsync(found.project.repoPath, { fetch: true, primaryBranch: mainBranch, report: reporter.log, beforeUpdate: validateMerge });
      if (checkoutBranch !== mainBranch) {
        for (const session of await guardedWorkspaceSessions(found.project, found.project.repoPath)) {
          bindRehomedSession(session.id, found.project, found.project.repoPath, found.project.repoPath);
          hub.emit(session.id, "session_meta", { branch: mainBranch, workspacePath: found.project.repoPath });
        }
      }
      reporter.log({ type: "phase", phase: "merge", message: `Merging ${branch} into ${mainBranch}.` });
      const output = await ws.mergeBranchAsync(found.project.repoPath, branch, { report: reporter.log, beforeMerge: validateMerge });
      merged = true;
      reporter.log({ type: "result", phase: "merge", output, message: `Merged ${branch} into ${mainBranch}.` });
      const main = { path: found.project.repoPath };
      reporter.log({ type: "phase", phase: "rehome", message: `Returning ${affected.length} session${affected.length === 1 ? "" : "s"} to ${mainBranch}.` });
      try {
        affected = await guardedWorkspaceSessions(found.project, cwd);
        const returned = [];
        for (const session of affected) {
          const latest = await sessionWorkspace(session.id, sup);
          if (!latest || path.resolve(latest) !== path.resolve(cwd)) continue;
          if (sup.isStreaming(session.id)) throw Object.assign(new Error("sessions_active"), { code: "sessions_active" });
          reporter.log({ type: "phase", phase: "rehome-session", message: `Returning session ${session.id} to ${mainBranch}.` });
          await sup.rehome(session.id, main.path);
          bindRehomedSession(session.id, found.project, cwd, main.path);
          returned.push(session);
          hub.emit(session.id, "session_meta", { branch: mainBranch, workspacePath: main.path });
          hub.emit(session.id, "session_merged", { sessionId: session.id, branch, into: mainBranch });
        }
        affected = returned;
      } catch (e) {
        throw Object.assign(new Error("merge_rehome_failed"), { code: "merge_rehome_failed", detail: String(e.message || e).slice(0, 400) });
      }
      reporter.log({ type: "phase", phase: "cleanup", message: `Removing ${branch} worktree and local branch.` });
      const validateCleanup = async () => {
        if (path.resolve(cwd) !== path.resolve(main.path) && (await guardedWorkspaceSessions(found.project, cwd)).length) {
          throw Object.assign(new Error("sessions_active"), { code: "sessions_active" });
        }
      };
      let cleanupOutput = "";
      if (path.resolve(cwd) !== path.resolve(found.project.repoPath)) {
        await ws.removeWorkspaceAsync({ repoPath: found.project.repoPath, workspacePath: cwd, force: false, primaryBranch: mainBranch, beforeRemove: validateCleanup });
      }
      cleanupOutput = await ws.deleteLocalBranchAsync(found.project.repoPath, branch, mainBranch, validateCleanup);
      reporter.log({ type: "result", phase: "cleanup", output: cleanupOutput, message: `Deleted ${branch}.` });
      hub.emit(null, "git_branch_deleted", { projectId: found.project.id, branch });
      const mergedOutput = [output, cleanupOutput].filter(Boolean).join("\n");
      const operation = reporter.finish({ httpStatus: 200, message: `Merged ${branch} into ${mainBranch} and returned sessions to ${mainBranch}.` });
      return c.json({ ok: true, merged: branch, into: mainBranch, deleted: true, sessionIds: affected.map(session => session.id), command: `git merge --no-ff --no-edit ${branch} && git branch -D ${branch}`, stdout: mergedOutput, stderr: "", workspacePath: found.project.repoPath, operation });
    } catch (e) {
      const statuses = { checkout_dirty: 409, git_status_unavailable: 409, main_worktree_external: 409, main_fetch_failed: 409, main_not_fast_forwardable: 409, git_switch_failed: 409, merge_conflict: 409, sessions_active: 409, merge_rehome_failed: 409, workspace_dirty: 409, branch_delete_failed: 409, repository_changed: 409 };
      const message = `${merged ? `Merge into ${mainBranch} completed; a subsequent step failed: ` : ""}${e.detail || e.message || e.code}`;
      if (statuses[e.code]) {
        const operation = reporter.finish({ status: "error", httpStatus: statuses[e.code], message });
        return err(c, statuses[e.code], e.code, { ...(e.detail ? { detail: e.detail } : {}), ...(merged ? { merged: branch, into: mainBranch } : {}), operation });
      }
      reporter.finish({ status: "error", httpStatus: 500, message });
      throw e;
      }
    }, reporter);
  });
}
