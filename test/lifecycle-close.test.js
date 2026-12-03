import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createIsolatedServerFixture } from "./helpers/isolated-server-fixture.js";

let fixture;

beforeEach(async () => {
  fixture = await createIsolatedServerFixture();
});

afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
});

test("close a worktree session: leaves Git context intact", async () => {
  const { mainSessionId } = fixture;
  const worktreeResponse = await fixture.post(`/api/sessions/${mainSessionId}/branch-context`, { branch: "feat/throwaway" });
  const { workspacePath: worktree } = await worktreeResponse.json();
  fs.writeFileSync(path.join(worktree, "junk.txt"), "uncommitted junk\n");

  const response = await fixture.post(`/api/sessions/${mainSessionId}/close`);
  assert.equal(response.status, 200);

  assert.equal(fs.existsSync(worktree), true);
  assert.match(fixture.git(fixture.repo, "branch", "--list"), /feat\/throwaway/);
  assert.equal(fixture.closedSessions().has(mainSessionId), true);
  const transcript = await (await fixture.get(`/api/sessions/${mainSessionId}/transcript`)).json();
  assert.ok(Array.isArray(transcript.records));
});

test("close a checkout session: nothing in git is touched", async () => {
  const sessionId = await fixture.checkoutSession();
  const before = fixture.git(fixture.repo, "rev-parse", "HEAD").trim();
  const response = await fixture.post(`/api/sessions/${sessionId}/close`);
  assert.equal(response.status, 200);
  assert.equal(fixture.git(fixture.repo, "branch", "--list", "main").trim(), "* main");
  assert.equal(fixture.git(fixture.repo, "rev-parse", "HEAD").trim(), before);
  assert.equal(fixture.git(fixture.repo, "status", "--porcelain").trim(), "");
  assert.equal(fixture.closedSessions().has(sessionId), true);
});

test("closing a parent also closes its child sessions", async () => {
  const parent = await fixture.checkoutSession();
  await fixture.post(`/api/sessions/${parent}/message`, { text: "parent transcript" });
  await new Promise(resolve => setTimeout(resolve, 180));
  await fixture.post(`/api/sessions/${parent}/stop`);
  const fork = await (await fixture.post(`/api/sessions/${parent}/branch-context`, {
    mode: "fork",
    branch: "branch/parent-child",
  })).json();
  await fixture.post(`/api/sessions/${parent}/close`);
  const closed = fixture.closedSessions();
  assert.equal(closed.has(parent), true);
  assert.equal(closed.has(fork.id), true);
  const childTranscript = await (await fixture.get(`/api/sessions/${fork.id}/transcript`)).json();
  assert.ok(Array.isArray(childTranscript.records));
});

test("opening a closed conversation puts it back on the sidebar", async () => {
  const { mainSessionId } = fixture;
  await fixture.post(`/api/sessions/${mainSessionId}/close`);
  const response = await fixture.post(`/api/sessions/${mainSessionId}/restore`);
  assert.deepEqual(await response.json(), { ok: true, restored: true });
  assert.equal(fixture.closedSessions().has(mainSessionId), false);
});

// Sync is set up (nothing listens at its address), the copies of `detached` are detached (pi-sync's marker and no
// binding), the /sync commands given are recorded, and so are the sessions loaded: loading is where the real
// supervisor attaches a detached copy (real-supervisor.test.js).
async function withSync(detached, run) {
  const previous = process.env.PI_SYNC_SERVER_URL;
  process.env.PI_SYNC_SERVER_URL = "http://127.0.0.1:9";
  const commands = [];
  const loaded = [];
  fixture.supervisor.command = async (id, text) => { commands.push([id, text]); return { action: "handled" }; };
  fixture.supervisor.syncCopy = id => ({ head: "e1", detached: detached.includes(id), has: () => true });
  fixture.supervisor.load = async id => { loaded.push(id); };
  try { await run(commands, loaded); } finally {
    if (previous === undefined) delete process.env.PI_SYNC_SERVER_URL;
    else process.env.PI_SYNC_SERVER_URL = previous;
  }
}

test("closing unloads the conversation and writes nothing into it; opening it again needs nothing from pi-sync", async () => {
  const id = await fixture.checkoutSession();
  await withSync([], async (commands, loaded) => {
    await fixture.post(`/api/sessions/${id}/message`, { text: "hello" });
    assert.equal(fixture.supervisor.isOpen(id), true);
    assert.equal((await fixture.post(`/api/sessions/${id}/close`)).status, 200);
    assert.deepEqual(commands, [], "no /sync detach: the conversation stays shared");
    assert.equal(fixture.supervisor.isOpen(id), false, "nothing here holds it any more");

    const started = Date.now();
    assert.deepEqual(await (await fixture.post(`/api/sessions/${id}/restore`)).json(), { ok: true, restored: true });
    assert.deepEqual([commands, loaded], [[], []], "no /sync attach: its binding was never removed");
    assert.ok(Date.now() - started < 2_000, "and nothing waits for the sync server");
    assert.equal(fixture.closedSessions().has(id), false);
  });
});

test("a detached copy is loaded, which attaches it, before it is opened", async () => {
  const { mainSessionId } = fixture;
  const other = await fixture.checkoutSession();
  await withSync([mainSessionId], async (_commands, loaded) => {
    await fixture.post(`/api/sessions/${mainSessionId}/close`);
    await fixture.post(`/api/sessions/${other}/close`);
    assert.deepEqual(await (await fixture.post(`/api/sessions/${mainSessionId}/restore`)).json(), { ok: true, restored: true });
    assert.deepEqual(loaded, [mainSessionId], "without the attach its next message would stay local");
    assert.deepEqual(await (await fixture.post(`/api/sessions/${other}/restore`)).json(), { ok: true, restored: true });
    assert.deepEqual(loaded, [mainSessionId], "one that is not detached is not loaded for it");
  });
});

test("a detached copy that cannot be attached stays closed, and says why", async () => {
  const parent = await fixture.checkoutSession();
  await fixture.post(`/api/sessions/${parent}/message`, { text: "parent transcript" });
  await new Promise(resolve => setTimeout(resolve, 180));
  await fixture.post(`/api/sessions/${parent}/stop`);
  const fork = await (await fixture.post(`/api/sessions/${parent}/branch-context`, { mode: "fork", branch: "branch/detached-fork" })).json();
  await withSync([parent, fork.id], async (_commands, loaded) => {
    await fixture.post(`/api/sessions/${parent}/close`);
    const unloaded = [];
    fixture.supervisor.unload = async id => { unloaded.push(id); };
    // The parent attaches; its fork does not (the supervisor lets a copy it could not attach go again itself).
    fixture.supervisor.load = async id => {
      loaded.push(id);
      if (id === fork.id) throw Object.assign(new Error("This conversation is not syncing: pi-sync did not attach it. Try again."), { code: "sync_detached", status: 409 });
    };
    const answer = await (await fixture.post(`/api/sessions/${parent}/restore`)).json();
    assert.deepEqual(answer, { ok: true, restored: false, syncError: "This conversation is not syncing: pi-sync did not attach it. Try again." });
    assert.deepEqual(loaded, [parent, fork.id]);
    assert.equal(fixture.closedSessions().has(parent), true, "the stale copy is not put up for typing");
    assert.deepEqual(unloaded, [parent], "and what was loaded for the attempt is let go again");

    // Opened from the synced list, the same copy fails the same way.
    const synced = await fixture.post(`/api/projects/${fixture.projectId}/sessions`, { mode: "synced", syncSessionId: parent });
    assert.equal(synced.status, 409);
    const body = await synced.json();
    assert.deepEqual([body.error, body.message], ["sync_open_failed", "This conversation is not syncing: pi-sync did not attach it. Try again."]);
  });
});

test("a conversation with queued messages is not closed: closing would drop them", async () => {
  const id = await fixture.checkoutSession();
  const stored = () => JSON.parse(fs.readFileSync(path.join(process.env.PI_WEB_HOME, "mock-sessions", `${fixture.mainSessionId}.json`), "utf8"));
  await fixture.post(`/api/sessions/${id}/message`, { text: "hello" });
  const unloaded = [];
  const unload = fixture.supervisor.unload.bind(fixture.supervisor);
  fixture.supervisor.unload = async session => { unloaded.push(session); return unload(session); };
  let queued = { steering: [], followUp: ["and then this"] };
  fixture.supervisor.queue = session => session === id ? queued : { steering: [], followUp: [] };

  const refused = await fixture.post(`/api/sessions/${id}/close`);
  assert.equal(refused.status, 409);
  const body = await refused.json();
  assert.equal(body.error, "session_queued");
  assert.match(body.message, /queued messages\. Send or clear them before closing/);
  assert.deepEqual([fixture.closedSessions().has(id), unloaded], [false, []], "nothing was stopped, unloaded or closed");

  // Close idle leaves it open too, and removing its project is refused.
  const old = { ...stored(), modified: new Date(Date.now() - 2 * 86_400_000).toISOString() };
  for (const session of [fixture.mainSessionId, id]) {
    const file = path.join(process.env.PI_WEB_HOME, "mock-sessions", `${session}.json`);
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.writeFileSync(file, JSON.stringify({ ...data, records: [...data.records.filter(r => r.role === "user"), { role: "user", text: "hi" }], modified: old.modified }));
  }
  fixture.supervisor.stopAll?.();
  const { ended } = await (await fixture.post(`/api/projects/${fixture.projectId}/end-idle`)).json();
  assert.deepEqual([ended.includes(id), fixture.closedSessions().has(id)], [false, false]);
  const removal = await fixture.remove(`/api/projects/${fixture.projectId}`);
  assert.deepEqual([removal.status, (await removal.json()).error], [409, "session_queued"]);
  assert.equal((await fixture.state()).projects.some(project => project.id === fixture.projectId), true, "the project is still there");

  // Once the queue is empty (sent or cleared), it closes.
  queued = { steering: [], followUp: [] };
  assert.equal((await fixture.post(`/api/sessions/${id}/close`)).status, 200);
  assert.equal(fixture.closedSessions().has(id), true);
});

test("opening a synchronized conversation that is closed here opens its own copy instead of writing a second one", async () => {
  const { mainSessionId } = fixture;
  await withSync([], async (commands, loaded) => {
    await fixture.post(`/api/sessions/${mainSessionId}/close`);
    const before = (await fixture.supervisor.allSessions()).length;
    const response = await fixture.post(`/api/projects/${fixture.projectId}/sessions`, { mode: "synced", syncSessionId: mainSessionId });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).id, mainSessionId);
    assert.deepEqual([commands, loaded], [[], []], "neither /sync open in a new session nor an attach it does not need");
    assert.equal((await fixture.supervisor.allSessions()).length, before, "no second session");
    assert.equal(fixture.closedSessions().has(mainSessionId), false, "and it is on the sidebar again");
  });
});

test("closing the last session on a clean, merged worktree offers to delete its branch", async () => {
  const clean = await fixture.createWorktreeSession("feat/done");
  const cleanup = (await (await fixture.post(`/api/sessions/${clean.sessionId}/close`)).json()).cleanup;
  assert.deepEqual(cleanup, { projectId: fixture.projectId, branch: "feat/done", primaryBranch: "main" });

  const dirty = await fixture.createWorktreeSession("feat/wip");
  fs.writeFileSync(path.join(dirty.workspacePath, "wip.txt"), "wip\n");
  assert.equal((await (await fixture.post(`/api/sessions/${dirty.sessionId}/close`)).json()).cleanup, null);
});

test("close idle closes only session trees with no activity for a day", async () => {
  const old = fixture.mainSessionId;
  const fresh = await fixture.checkoutSession();
  const file = path.join(process.env.PI_WEB_HOME, "mock-sessions", `${old}.json`);
  const stored = JSON.parse(fs.readFileSync(file, "utf8"));
  // Prompted so it is listed; last touched two days ago.
  stored.records.push({ role: "user", text: "hi" });
  stored.modified = new Date(Date.now() - 2 * 86_400_000).toISOString();
  fs.writeFileSync(file, JSON.stringify(stored));

  const { ended } = await (await fixture.post(`/api/projects/${fixture.projectId}/end-idle`)).json();
  assert.deepEqual(ended, [old]);
  assert.equal(fixture.closedSessions().has(fresh), false);
  const project = (await fixture.state()).projects.find(item => item.id === fixture.projectId);
  assert.deepEqual(project.closed.map(item => item.id), [old]);
});

test("removing a project closes its sessions and drops it from the list; the checkout stays", async () => {
  const { mainSessionId, projectId } = fixture;
  const response = await fixture.remove(`/api/projects/${projectId}`);
  assert.equal(response.status, 200);
  assert.equal(fixture.closedSessions().has(mainSessionId), true);
  assert.equal((await fixture.state()).projects.some(project => project.id === projectId), false);
  assert.equal(fs.existsSync(path.join(fixture.repo, ".git")), true);
});

test("a new session never switches a checkout another session is working in", async () => {
  const holder = await fixture.checkoutSession();
  const file = path.join(process.env.PI_WEB_HOME, "mock-sessions", `${holder}.json`);
  const stored = JSON.parse(fs.readFileSync(file, "utf8"));
  stored.records.push({ role: "user", text: "working on a branch here" });
  fs.writeFileSync(file, JSON.stringify(stored));
  fixture.git(fixture.repo, "checkout", "-q", "-b", "feat/by-hand");

  const response = await fixture.post(`/api/projects/${fixture.projectId}/sessions`, { branch: "main", pull: "background" });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.branch, "feat/by-hand", "the new session starts where the checkout is");
  assert.match(body.notice, /not switched to main/);
  await new Promise(resolve => setTimeout(resolve, 200)); // let the background update run
  assert.equal(fixture.git(fixture.repo, "branch", "--show-current").trim(), "feat/by-hand");

  // With nobody working there, a new session brings the checkout back to main as before.
  await fixture.post(`/api/sessions/${holder}/close`);
  await fixture.post(`/api/sessions/${body.id}/close`);
  await fixture.post(`/api/sessions/${fixture.mainSessionId}/close`);
  // The earlier background update may still hold the repository briefly under load.
  let again;
  for (let attempt = 0; attempt < 50; attempt++) {
    again = await (await fixture.post(`/api/projects/${fixture.projectId}/sessions`, { branch: "main" })).json();
    if (again.error !== "repository_busy") break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(again.branch, "main", JSON.stringify(again));
  assert.equal(fixture.git(fixture.repo, "branch", "--show-current").trim(), "main");
});
