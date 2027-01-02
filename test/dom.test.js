import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { marked } from "marked";
import createDOMPurify from "dompurify";

const state = {
  apiContractVersion: 5,
  buildId: "test",
  capabilities: ["provider-auth", "github-device-auth", "repository-sources", "session-activity", "slash-commands", "project-hooks", "workspace-actions", "workspace-contexts", "workspace-branches", "pi-resources", "extension-activity", "extension-ui", "subagent-activity", "file-explorer"],
  mode: "mock",
  defaultModel: "mock/fast",
  defaultThinkingLevel: "xhigh",
  models: [
    { id: "mock/fast", provider: "mock", label: "Mock Fast" },
    { id: "mock/smart", provider: "mock", label: "Mock Smart" },
  ],
  projects: [{
    id: "p1", name: "demo", repoPath: "/tmp/demo", branch: "main",
    branches: ["main", "develop", "feature/alpha", "feature/beta", "feature/gamma", "feature/delta", "feature/epsilon"], remoteBranches: ["origin/feature/remote-ui"], worktrees: { main: "/tmp/demo" },
    contexts: [
      { id: "ctx-main", branch: "main", path: "/tmp/demo", kind: "checkout", dirty: false, status: "clean", ahead: 0, behind: 0, head: "abcdef1234567890", commit: { hash: "abcdef1234567890", shortHash: "abcdef12", subject: "Initial project commit" }, statusDetails: { total: 4, staged: 1, unstaged: 2, untracked: 1, conflicts: 0 }, sessions: [
        { id: "s1", title: "New session", when: "now", streaming: false },
        { id: "sibling", title: "Sibling session", when: "now", streaming: false },
      ] },
      { id: "ctx-feature", branch: "feature/viewer", path: "/tmp/demo-feature", kind: "worktree", dirty: true, status: "dirty", ahead: 0, behind: 0, sessions: [] },
    ],
    workspaceStatus: { main: { id: "ctx-main", branch: "main", path: "/tmp/demo", kind: "checkout", dirty: false, status: "clean", ahead: 0, behind: 0, sessions: [], externalMain: false, protected: false } }, hooks: { check: true }, updated: "now",
    sessions: [
      { id: "s1", title: "New session", draft: false, contextId: "ctx-main", branch: "main", workspacePath: "/tmp/demo", model: "mock/fast", when: "now", streaming: false, children: [] },
      { id: "sibling", title: "Sibling session", contextId: "ctx-main", branch: "main", workspacePath: "/tmp/demo", model: "mock/fast", when: "now", streaming: false, children: [] },
    ],
  }],
  chats: [],
  sync: { configured: false, serverUrl: "", allConversations: false },
  providers: [
    { id: "anthropic", name: "Anthropic", configured: true, source: "stored", authType: "oauth", sourceLabel: "OAuth", availableModels: 2, authMethods: [{ id: "oauth", label: "Anthropic OAuth", subscription: true }, { id: "api_key", label: "Anthropic API key" }], canLogout: true },
    { id: "openai", name: "OpenAI", configured: false, availableModels: 0, authMethods: [{ id: "api_key", label: "OpenAI API key" }], canLogout: false },
  ],
  repositorySources: { default: "github", sources: [{ id: "github", enabled: true, configured: false, authenticated: false, owner: "bry-guy" }, { id: "git-url", enabled: true }] },
  settings: { githubOwner: { value: "bry-guy", editable: true }, defaultRepositorySource: { value: "github", editable: true } },
  piConfiguration: {
    config: { profile: "https://github.com/bry-guy/dotfiles", profileSource: "explicit", packages: ["npm:context-mode"], extensions: [] },
    profile: { status: "loaded", source: "https://github.com/bry-guy/dotfiles", error: null },
    warnings: [],
    runtime: { extensions: [{ path: "context-mode" }], errors: [], skills: [{ name: "todo-discipline", path: "/tmp/todo/SKILL.md" }], prompts: 0 },
  },
};
const transcript = { sessionId: "s1", seq: 0, streaming: false, records: [] };

function json(data, ok = true, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}

async function boot(url = "http://pi-web.test/") {
  const dom = new JSDOM("<!doctype html><html><body><pi-app></pi-app></body></html>", {
    url,
    pretendToBeVisual: true,
  });
  let narrowViewport = false;
  let stateReads = 0;
  dom.setNarrowViewport = value => { narrowViewport = value; };
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    history: dom.window.history,
    HTMLElement: dom.window.HTMLElement,
    customElements: dom.window.customElements,
    Node: dom.window.Node,
    Event: dom.window.Event,
    KeyboardEvent: dom.window.KeyboardEvent,
    MouseEvent: dom.window.MouseEvent,
    CustomEvent: dom.window.CustomEvent,
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
    matchMedia: () => ({ matches: narrowViewport, addEventListener() {}, removeEventListener() {} }),
    EventSource: class { close() {} },
    marked,
    DOMPurify: createDOMPurify(dom.window),
    fetch: async (input, options = {}) => {
      const url = String(input);
      if (url === "/api/state") {
        stateReads++;
        if (dom.window.__addSyncTargetOnStateRefresh && stateReads > 1 && !state.projects[0].sessions.some(session => session.id === "sync-target")) {
          state.projects[0].sessions.push({ id: "sync-target", title: "Canonical session", contextId: "ctx-main", branch: "main", workspacePath: "/tmp/demo", model: "mock/fast", when: "now", streaming: false, children: [] });
        }
        if (dom.window.__holdState) return new Promise(resolve => { dom.window.__resolveState = () => resolve(json(state)); });
        return json(state);
      }
      if (url === "/api/models") return json({ models: state.models });
      if (url.startsWith("/api/logs")) return json({ file: "logs/pi-web.log", logs: [{ at: Date.now(), level: "info", source: "operation", message: "Server is ready." }] });
      if (url === "/api/events") return new Response(": connected v1\n\n", { headers: { "content-type": "text/event-stream" } });
      if (url.startsWith("/api/github/public-repos")) return json({ repos: [{ name: "pi-web", fullName: "bry-guy/pi-web", private: false }], nextPage: null });
      if (url === "/api/github/device-login" && options.method === "POST") return json({ flow: { id: "ghf1", state: "waiting_user", userCode: "TEST-CODE", verificationUri: "https://github.com/login/device", expiresAt: "2099-01-01T00:00:00.000Z" } }, true, 202);
      if (url === "/api/github/device-login/ghf1" && !options.method) {
        if (dom.window.__githubLoginComplete) return json({ flow: { id: "ghf1", state: "complete", account: { login: "logged-owner" } } });
        return json({ flow: { id: "ghf1", state: "waiting_user", userCode: "TEST-CODE", verificationUri: "https://github.com/login/device", expiresAt: "2099-01-01T00:00:00.000Z" } });
      }
      if (url === "/api/github/device-login/ghf1" && options.method === "DELETE") return json({ ok: true });
      if (url.startsWith("/api/sessions/") && url.endsWith("/transcript")) {
        dom.window.__transcriptReads = (dom.window.__transcriptReads || 0) + 1;
        if (dom.window.__transcriptError) return json(dom.window.__transcriptError, false, dom.window.__transcriptErrorStatus || 409);
        if (dom.window.__holdTranscript) return new Promise(resolve => {
          dom.window.__transcriptResolvers ||= [];
          dom.window.__transcriptResolvers.push(() => resolve(json(dom.window.__transcriptResponse || transcript)));
        });
        return json(dom.window.__transcriptResponse || transcript);
      }
      if (url.includes("/api/sessions/") && url.includes("/extension-ui/") && options.method === "POST") {
        dom.window.__extensionUiResponses = dom.window.__extensionUiResponses || [];
        dom.window.__extensionUiResponses.push(JSON.parse(options.body || "{}"));
        return json({ ok: true });
      }
      if (url === "/api/sessions/s1/name" && options.method === "POST") {
        dom.window.__renameBody = JSON.parse(options.body || "{}");
        return json({ ok: true, name: dom.window.__renameBody.name });
      }
      if (url.includes("/api/sessions/") && url.includes("/extension-ui/") && options.method === "DELETE") return json({ ok: true, cancelled: true });
      if (url === "/api/sessions/s1/push-preview") return json({ ok: true, branch: "main", upstream: "origin/main", head: "head-2", baseHead: "head-1", commitCount: 2, commits: [{ hash: "head-2", shortHash: "head-2", subject: "second commit" }, { hash: "head-1", shortHash: "head-1", subject: "first commit" }] });
      if (url === "/api/sessions/s1/push" && options.method === "POST") {
        const operationId = options.headers?.["x-pi-operation-id"] || "test-push";
        return json({ ok: true, branch: "main", upstream: "origin/main", operation: { id: operationId, status: "success", httpStatus: 200, events: [{ at: Date.now(), type: "result", message: "Pushed main to origin/main." }] } });
      }
      if (url === "/api/sessions/s1/merge-local" && options.method === "POST") {
        const operationId = options.headers?.["x-pi-operation-id"] || "test-merge";
        if (dom.window.__holdMerge) return new Promise(resolve => { dom.window.__resolveMerge = () => resolve(dom.window.__mergeFails ? json({ error: "http_502" }, false, 502) : json({ ok: true, merged: "feat/ship", into: "main", deleted: true, operation: { id: operationId, status: "success", httpStatus: 200, events: [{ at: Date.now(), type: "result", message: "Merged feat/ship into main." }] } })); });
        return json({ ok: true, merged: "feat/ship", into: "main", deleted: true, operation: { id: operationId, status: "success", httpStatus: 200, events: [{ at: Date.now(), type: "result", message: "Merged feat/ship into main." }] } });
      }
      if (url === "/api/projects/p1/fetch" && options.method === "POST") {
        dom.window.__fetchCalls = (dom.window.__fetchCalls || 0) + 1;
        dom.window.__fetchBody = JSON.parse(options.body || "{}");
        const operationId = options.headers?.["x-pi-operation-id"] || options.headers?.get?.("x-pi-operation-id") || "test-fetch";
        return json({ ok: true, projectId: "p1", fetched: true, operation: { id: operationId, status: "success", httpStatus: 200, events: [{ at: Date.now(), type: "result", message: "Fetched Git branches." }] } });
      }
      if (url.includes("/api/sessions/") && url.endsWith("/close") && options.method === "POST") {
        const operationId = options.headers?.["x-pi-operation-id"] || "test-close";
        return json({ ok: true, operation: { id: operationId, status: "success", httpStatus: 200, events: [{ at: Date.now(), type: "result", message: "Session closed." }] } });
      }
      if (url.endsWith("/message") && options.method === "POST") {
        const request = { url, body: JSON.parse(options.body || "{}") };
        dom.window.__writeRequests = [...(dom.window.__writeRequests || []), request];
        const response = () => dom.window.__failWrites ? json({ error: "session_busy" }, false, 409) : json({ ok: true });
        if (dom.window.__holdMessage) return new Promise(resolve => { dom.window.__releaseMessage = () => resolve(response()); });
        return response();
      }
      if (url.endsWith("/bang") && options.method === "POST") {
        const request = { url, body: JSON.parse(options.body || "{}") };
        dom.window.__writeRequests = [...(dom.window.__writeRequests || []), request];
        return dom.window.__failWrites ? json({ error: "session_busy" }, false, 409) : json({ ok: true });
      }
      if (url === "/api/sessions/rm-new/models") return json({ models: [{ id: "antigravity/neon", provider: "antigravity", label: "Gemini Neon" }] });
      if (url === "/api/sessions/rm-old/models") return json({ error: "models_unsupported", message: "Listing models needs a newer pi-sync on tau" }, false, 409);
      if (/^\/api\/sessions\/[^/]+\/models$/.test(url)) dom.window.__localModelFetches = (dom.window.__localModelFetches || 0) + 1;
      if (url === "/api/sessions/s1/commands") return json({ commands: [
        { name: "settings", description: "Open settings", source: "pi" },
        { name: "model", description: "Select a model", source: "pi" },
        { name: "name", description: "Set the session display name", source: "pi" },
      ] });
      if (url === "/api/sessions/s1/command" && options.method === "POST") {
        const request = { url, body: JSON.parse(options.body || "{}") };
        dom.window.__writeRequests = [...(dom.window.__writeRequests || []), request];
        if (dom.window.__failWrites && !request.body.text.startsWith("/sync")) return json({ error: "session_busy" }, false, 409);
        return json({ ok: true, action: request.body.text.startsWith("/sync") ? "notice" : "session_meta", message: "sync is available" });
      }
      if (url === "/api/sessions/s1/branch-context" && options.method === "POST" && JSON.parse(options.body || "{}").mode === "fork") {
        const body = JSON.parse(options.body);
        dom.window.__forkBody = body;
        state.projects[0].sessions.push({ id: "s-fork", title: body.name, contextId: "ctx-feature", branch: body.branch, workspacePath: "/tmp/demo-feature", model: "mock/fast", when: "now", streaming: false, children: [] });
        return json({ id: "s-fork", forkedFrom: "s1", branch: body.branch, contextId: "ctx-feature", workspacePath: "/tmp/demo-feature", setupNeeded: false, operation: { id: options.headers?.["x-pi-operation-id"] || "test-fork", status: "success", httpStatus: 200, events: [{ at: Date.now(), type: "result", message: `Forked session s-fork on ${body.branch}.` }] } });
      }
      if (url === "/api/sessions/s1/branch-context" && options.method === "POST") {
        const project = state.projects[0];
        const session = project.sessions.find(item => item.id === "s1");
        Object.assign(session, { branch: "develop", contextId: "ctx-develop", workspacePath: "/tmp/demo-develop" });
        project.contexts.find(context => context.id === "ctx-main").sessions = project.contexts.find(context => context.id === "ctx-main").sessions.filter(item => item.id !== "s1");
        project.contexts.push({ id: "ctx-develop", branch: "develop", path: "/tmp/demo-develop", kind: "worktree", dirty: false, status: "clean", ahead: 0, behind: 0, sessions: [session] });
        const operationId = options.headers?.["x-pi-operation-id"] || "test-switch";
        return json({ ok: true, id: "s1", branch: "develop", contextId: "ctx-develop", workspacePath: "/tmp/demo-develop", operation: { id: operationId, status: "success", httpStatus: 200, events: [{ at: Date.now(), type: "result", message: "Switched session s1 to develop." }] } });
      }
      if (url.endsWith("/hooks/setup") && options.method === "POST") {
        dom.window.__setupStarted = true;
        dom.window.__setupCalls = (dom.window.__setupCalls || 0) + 1;
        const operationId = options.headers?.["x-pi-operation-id"] || "test-setup";
        if (dom.window.__holdSetup) return new Promise(resolve => { dom.window.__resolveSetup = () => resolve(dom.window.__setupFails ? json({ error: "http_502" }, false, 502) : json({ hook: "setup", ok: true, exit: 0, stdout: "setup ok\n", operation: { id: operationId, status: "success", events: [{ at: Date.now(), type: "result", message: "Setup complete." }] } })); });
        return json({ hook: "setup", ok: true, exit: 0, stdout: "setup ok\n", operation: { id: operationId, status: "success", events: [{ at: Date.now(), type: "result", message: "Setup complete." }] } });
      }
      if (url.endsWith("/hooks/check") && options.method === "POST") {
        const operationId = options.headers?.["x-pi-operation-id"] || "test-check";
        return json({ hook: "check", ok: true, exit: 0, command: "npm test", stdout: "check ok\n", stderr: "", operation: { id: operationId, status: "success", events: [{ at: Date.now(), type: "result", message: "check ok" }] } });
      }
      if (url === "/api/settings") {
        const patch = JSON.parse(options.body || "{}");
        dom.window.__settingsPatches = [...(dom.window.__settingsPatches || []), patch];
        if (patch.githubOwner !== undefined) state.settings.githubOwner.value = patch.githubOwner;
        return json({ ok: true });
      }
      if (url === "/api/remote-workspaces" && !options.method) return json(dom.window.__workers);
      if (url === "/api/remote-workspaces/reload" && options.method === "POST") return json({ results: [{ name: "app", ok: true, status: 200, error: null }, { name: "scratch", ok: false, status: 409, error: "workspace_busy" }] });
      const workerCall = url.match(/^\/api\/remote-workspaces\/([^/]+)\/(restart|reset|reload)$/);
      if (workerCall && options.method === "POST") {
        dom.window.__workerCalls = [...(dom.window.__workerCalls || []), { name: workerCall[1], action: workerCall[2], body: JSON.parse(options.body || "{}") }];
        return dom.window.__workerError ? json({ error: dom.window.__workerError }, false, 409) : json({ ok: true });
      }
      if (url === "/api/sessions/s1/model") return json({ ok: true });
      if (url === "/api/chats") return json({ id: "c1" });
      if (url.includes("/api/projects/") && url.endsWith("/sessions")) {
        dom.window.__newSessionBody = JSON.parse(options.body || "{}");
        state.projects[0].sessions.unshift({ id: "s2", title: "Chat Name", draft: true, branch: "feature/from-picker", contextId: "ctx-feature", workspacePath: "/tmp/demo-feature", model: "mock/fast", when: "now", streaming: false, children: [] });
        return json({ id: "s2", projectId: "p1", branch: "feature/from-picker", contextId: "ctx-feature", workspacePath: "/tmp/demo-feature", setupNeeded: true, operation: { id: options.headers?.["x-pi-operation-id"] || "test-create", status: "success", httpStatus: 200, events: [{ at: Date.now(), type: "result", message: "Created session s2 on feature/from-picker." }] } });
      }
      if (url === "/api/projects") return json({ id: "p2", sessionId: "s2", setupNeeded: true });
      if (url.startsWith("/api/sessions/") && url.endsWith("/history")) {
        return json({ entries: [{ id: "op-1", kind: "hook", title: "Setup hook", status: "success", exit: 0, at: Date.now(), output: "installed dependencies\n" }] });
      }
      if (url.includes("/api/projects/") && url.includes("/file?")) {
        const params = new URL(url, "http://pi-web.test").searchParams;
        const target = params.get("target") || "origin";
        const targets = ["origin", "primary"];
        return json({
          path: "src/app.js", size: 18, binary: false, content: "const answer = 42;\n",
          highlighted: '<span class="hljs-keyword">const</span> answer = <span class="hljs-number">42</span>;\n',
          language: "javascript", target, targets,
          diff: target === "origin" ? { target, targets, label: "vs origin", changed: false, binary: false, lines: [] } : { target, targets, label: "vs main", adds: 2, dels: 0, changed: true, binary: false,
            lines: [{ sign: "", hunk: true, text: "@@ -1 +1,2 @@" }, { sign: "+", text: "const answer = 42;" }] },
        });
      }
      if (url.includes("/api/projects/") && (url.endsWith("/files") || url.includes("/files?"))) {
        dom.window.__fileListCalls = (dom.window.__fileListCalls || 0) + 1;
        const target = new URL(url, "http://pi-web.test").searchParams.get("target") || "origin";
        const targets = ["origin", "primary"];
        const tree = target === "origin" ? [
          { n: "src", p: "src", s: "modified", c: [{ n: "app.js", p: "src/app.js", s: "modified" }] },
          { n: ".github", p: ".github", c: [{ n: "ci.yml", p: ".github/ci.yml" }] },
          { n: "README.md", p: "README.md" },
          { n: ".env", p: ".env" },
          { n: "new.js", p: "new.js", s: "new" },
        ] : [
          { n: "src", p: "src", s: "modified", c: [{ n: "app.js", p: "src/app.js", s: "modified" }, { n: "untouched.js", p: "src/untouched.js" }] },
          { n: "new.js", p: "new.js", s: "new" },
          { n: "old.js", p: "old.js", s: "removed" },
          { n: "README.md", p: "README.md" },
        ];
        return json({ target, targets, tree });
      }
      return json({ ok: true });
    },
  });

  await import(`../public/js/main.js?dom-test=${Date.now()}`);
  await new Promise(resolve => setTimeout(resolve, 10));
  return dom;
}

test("DOM gate: actions, focus, models, and keyboard paths work", async () => {
  // The URL names the session to open on load (not the first one, which opens by default).
  const dom = await boot("http://pi-web.test/?s=sibling");
  const { store } = await import("../public/js/store.js");
  assert.equal(store.state.sessionId, "sibling", "the session in the URL opens on load");
  assert.equal(dom.window.history.length, 1, "opening it on load adds no Back step");
  (await import("../public/js/shell.js")).selectSession("p1", "s1", { history: "replace" });
  assert.equal(dom.window.location.search, "?s=s1");
  const { api, applyEvent: applyEventNow, openTranscript, refreshState, shouldBufferEvent } = await import("../public/js/api.js");
  // The thread renders streaming events once per frame; assertions read the DOM right away, so flush it.
  const flushThreads = () => dom.window.document?.querySelectorAll("pi-thread")?.forEach(thread => { if (thread.renderQueued) thread.render(); });
  const applyEvent = (...args) => { const result = applyEventNow(...args); flushThreads(); return result; };
  const notify = store.notify.bind(store);
  store.notify = (...args) => { const result = notify(...args); flushThreads(); return result; };
  assert.equal(shouldBufferEvent("text_delta"), true);
  assert.equal(shouldBufferEvent("session_switched"), false);
  await api.message("s1", "token message", "prompt", [], "token-client");
  await api.bang("s1", "pwd");
  await api.command("s1", "/skill test", "prompt");
  await api.command("s1", "/sync status");
  assert.deepEqual(dom.window.__writeRequests.slice(-4).map(request => Object.keys(request.body).sort()), [["clientMessageId", "images", "mode", "text"], ["cmd"], ["mode", "text"], ["mode", "text"]]);
  let transcriptReads = dom.window.__transcriptReads || 0;
  dom.window.__transcriptError = { error: "other_conflict" };
  await openTranscript("s1");
  assert.equal(dom.window.__transcriptReads, transcriptReads + 1, "other transcript 409 errors fail fast");
  dom.window.__transcriptError = null;
  store.set({ error: null });
  const { openSessionPicker, selectSession } = await import("../public/js/shell.js");
  const root = dom.window.document.querySelector("pi-app");
  Object.defineProperty(dom.window.document, "visibilityState", { configurable: true, value: "visible" });
  assert.ok(root.querySelector("pi-sidebar"));
  assert.match(root.querySelector(".model-chip").textContent, /Mock Fast/);
  const parentSession = store.state.projects[0].sessions[0];
  parentSession.children = [{ id: "child", title: "Child session", children: [] }];
  store.state.openTree[parentSession.id] = true;
  store.notify("state");
  assert.ok(root.querySelector("[data-id='child']"));
  root.querySelector("[data-tree-id='s1']").click();
  assert.equal(root.querySelector("[data-id='child']"), null, "parent sessions collapse their children");
  parentSession.children = [];
  store.notify("state");
  assert.equal(root.querySelector(".workspace-branch").textContent, "demo · main");
  assert.equal(root.querySelector(".workspace-commit"), null);
  // Questions dock above the composer, nothing is blocked, and each one goes away once answered.
  const card = () => root.querySelector("pi-extension-ui .ask-card");
  applyEvent({ v: 1, seq: 1, sessionId: "s1", type: "extension_ui_request", requestId: "ui-1", method: "select", title: "Choose a conversation", options: ["one", "two"] });
  assert.match(card().textContent, /Choose a conversation/);
  assert.equal(dom.window.document.body.classList.contains("modal-open"), false, "a question is not a modal");
  assert.ok(card().closest(".screen[data-screen='chat']"), "it sits in the chat, above the composer");
  root.querySelector("[data-extension-ui-option='1']").click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(card(), null);
  assert.deepEqual(dom.window.__extensionUiResponses.at(-1), { value: "two" });
  applyEvent({ v: 1, seq: 2, sessionId: "s1", type: "extension_ui_request", requestId: "ui-2", method: "confirm", title: "Continue", message: "Proceed?" });
  root.querySelector("[data-extension-ui-confirm='yes']").click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(card(), null);
  assert.deepEqual(dom.window.__extensionUiResponses.at(-1), { confirmed: true });
  // Typed answers go in the message box, whose button becomes Answer.
  const composerText = () => root.querySelector("pi-composer textarea");
  const sendButton = () => root.querySelector("pi-composer .send-btn");
  const answerWith = async text => {
    composerText().value = text;
    sendButton().click();
    await new Promise(resolve => setTimeout(resolve, 0));
  };
  assert.equal(sendButton().textContent, "↑");
  applyEvent({ v: 1, seq: 3, sessionId: "s1", type: "extension_ui_request", requestId: "ui-3", method: "input", title: "Name", placeholder: "Session name" });
  assert.equal(card().querySelector("input, textarea"), null, "the card has no text field of its own");
  assert.equal(sendButton().textContent, "Answer");
  await answerWith("Web session");
  assert.deepEqual(dom.window.__extensionUiResponses.at(-1), { value: "Web session" });
  assert.equal(composerText().value, "", "the answer leaves the message box");
  assert.equal(sendButton().textContent, "↑");
  applyEvent({ v: 1, seq: 4, sessionId: "s1", type: "extension_ui_request", requestId: "ui-4", method: "editor", title: "Edit", prefill: "before" });
  assert.equal(composerText().value, "before", "a suggested answer starts the draft");
  await answerWith("after");
  assert.deepEqual(dom.window.__extensionUiResponses.at(-1), { value: "after" });
  // ask_user_question: option rows with descriptions, plus an inline "type your own" field.
  applyEvent({ v: 1, seq: 5, sessionId: "s1", type: "extension_ui_request", requestId: "ui-5", method: "select", title: "[Approach] Which one?", options: ["1. Fast — quick fix", "2. Thorough — full rewrite", "3. Type something."] });
  assert.match(root.querySelector(".ask-head").textContent, /Approach/);
  assert.equal(root.querySelectorAll(".ask-option").length, 2, "the 'Type something.' row becomes the message box");
  assert.match(root.querySelector(".ask-option small").textContent, /quick fix/);
  await answerWith("Neither");
  assert.deepEqual(dom.window.__extensionUiResponses.at(-1), { value: "3. Type something." }, "a typed answer picks the questionnaire's own row");
  applyEvent({ v: 1, seq: 51, sessionId: "s1", type: "extension_ui_request", requestId: "ui-5b", method: "input", title: "[Approach] Which one?\n\n1. Fast — quick fix\n2. Thorough — full rewrite\n\nType your answer:", placeholder: "" });
  assert.equal(card(), null, "its follow-up prompt is answered without showing");
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(dom.window.__extensionUiResponses.at(-1), { value: "Neither" });
  assert.equal(store.state.asks.s1, undefined);
  // Multi-select: checkboxes, sent as the numbers the questionnaire expects.
  applyEvent({ v: 1, seq: 6, sessionId: "s1", type: "extension_ui_request", requestId: "ui-6", method: "input", title: "Pick some\n\n1. A — first\n2. B — second\n\nEnter the numbers", placeholder: "1,3; custom answer" });
  const box = root.querySelector("[data-extension-ui-check='2']");
  box.checked = true;
  box.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  await answerWith("");
  assert.deepEqual(dom.window.__extensionUiResponses.at(-1), { value: "2" });
  // A question answered or timed out elsewhere disappears; another session's question waits there.
  applyEvent({ v: 1, seq: 7, sessionId: "s1", type: "extension_ui_request", requestId: "ui-7", method: "confirm", title: "Gone soon" });
  assert.ok(card());
  applyEvent({ v: 1, seq: 8, sessionId: "s1", type: "extension_ui_resolved", requestId: "ui-7" });
  assert.equal(card(), null, "a resolved question goes away");
  applyEvent({ v: 1, seq: 9, sessionId: "sibling", type: "extension_ui_request", requestId: "ui-8", method: "confirm", title: "Elsewhere" });
  assert.equal(card(), null, "only the open conversation's question shows");
  assert.ok(store.state.asks.sibling, "and the other one is kept for its session");
  delete store.state.asks.sibling;
  // An extension's notify() is a status line, not a message from Pi.
  applyEvent({ v: 1, seq: 10, sessionId: "s1", type: "extension_ui_notify", message: "Observational memory: observer running on ~56-token chunk", level: "info" });
  assert.match(root.querySelector("pi-thread .extension-notice")?.textContent || "", /observer running on ~56-token chunk/);
  assert.equal(root.querySelector("pi-thread .command-notice"), null, "an extension notice is not shown as a Pi message");
  store.set({ commandNotice: null });
  const project = store.state.projects[0];
  const session = project.sessions.find(item => item.id === "s1");
  const originalSession = { ...session };
  project.contexts.push({ id: "ctx-missing", branch: null, path: "/tmp/missing", kind: "unavailable", dirty: null, status: "unavailable", sessions: [session] });
  Object.assign(session, { contextId: "ctx-missing", branch: null, workspacePath: "/tmp/missing" });
  openSessionPicker("p1", { mode: "switch", sourceSessionId: "s1" });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(root.querySelector("[data-act='apply-session-branch'][data-mode='switch']"), null, "switch action is removed");
  root.querySelector("[data-act='close-session-picker']").click();
  Object.assign(session, originalSession);
  project.contexts.pop();
  store.notify("state");

  store.state.transcripts.sibling = { records: [], streaming: true, seq: -1 };
  store.notify("transcript");
  const send = root.querySelector(".send-btn");
  assert.equal(send.disabled, false);
  const composerTextarea = root.querySelector(".composer textarea");
  assert.equal(composerTextarea.getAttribute("rows"), "1", "composer starts as a single line");
  const composerMeasure = root.querySelector(".composer-measure");
  Object.defineProperty(composerMeasure, "scrollHeight", {
    configurable: true,
    get: () => composerMeasure.value.length > 20 ? 70 : 38,
  });
  composerTextarea.value = "A message that wraps to two lines in the composer.";
  composerTextarea.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  assert.equal(Number.parseInt(composerTextarea.style.height, 10), 70, "the editor grows with its draft, no button needed");
  assert.equal(root.querySelector(".composer-expand-btn"), null, "there is no expand control");
  Object.defineProperty(composerMeasure, "scrollHeight", { configurable: true, get: () => composerMeasure.value.length > 20 ? 2000 : 38 });
  composerTextarea.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  const capped = Number.parseInt(composerTextarea.style.height, 10);
  assert.ok(capped > 70 && capped <= 100, "growth stops at the 3-line cap, then the editor scrolls");
  assert.equal(composerTextarea.style.overflowY, "auto");
  composerTextarea.value = "";
  composerTextarea.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  assert.ok(Number.parseInt(composerTextarea.style.height, 10) < 50, "an empty draft shrinks back to a single line");
  assert.doesNotMatch(root.querySelector(".composer textarea").placeholder, /Another session/);
  assert.equal(root.querySelector("[data-id='sibling']").classList.contains("streaming"), true);
  assert.equal(root.querySelector("pi-header [data-act='settings']"), null);
  assert.equal(root.querySelector("pi-sidebar [data-act='settings']").tagName, "BUTTON", "the sidebar has a settings button");
  root.querySelector("pi-sidebar [data-act='settings']").click();
  assert.equal(store.state.view, "settings");
  assert.ok(root.querySelector("pi-settings"));
  assert.equal(root.querySelector("main.col").classList.contains("settings-open"), true);
  assert.equal(root.querySelectorAll("pi-settings .settings-nav-head .settings-close").length, 1, "the list header has one back control");
  store.set({ view: "chat" });
  assert.equal(root.querySelector("main.col").classList.contains("settings-open"), false);
  store.set({ view: "chat" });
  root.querySelector("pi-header [data-act='session-panel']").click();
  assert.ok(root.querySelector(".session-picker"));
  assert.equal(root.querySelector("[data-act='apply-session-branch'][data-mode='switch']"), null);
  assert.equal(root.querySelector("[data-act='open-fork']").disabled, false, "Fork is an enabled action");
  assert.equal(root.querySelector("[data-act='merge-branch']").disabled, true);
  assert.equal(root.querySelector("[data-act='delete-branch']").disabled, true);
  assert.match(root.querySelector(".session-disabled-reason")?.textContent || "", /primary checkout/, "the disabled reason is visible, not only a tooltip");
  assert.equal(root.querySelector(".session-picker [data-session-name]"), null, "the session panel no longer edits the name");
  assert.equal(root.querySelector(".session-picker .branch-picker-trigger"), null, "the branch dropdown is replaced by Switch");
  globalThis.prompt = (_label, value) => { assert.equal(value, "New session", "Rename starts from the current title"); return "  ui-audit  "; };
  root.querySelector(".session-picker [data-act='rename-session']").click();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(dom.window.__renameBody, { name: "ui-audit" }, "Rename sends the trimmed name");
  globalThis.prompt = () => "x".repeat(121);
  root.querySelector(".session-picker [data-act='rename-session']").click();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.match(root.querySelector(".session-picker-error")?.textContent || "", /1 to 120 characters/);
  store.set({ sessionPickerError: null });
  delete globalThis.prompt;
  const forkOpener = root.querySelector("[data-act='open-fork']");
  forkOpener.focus();
  const dialog = root.querySelector(".session-picker");
  store.notify("state");
  assert.equal(root.querySelector("[data-act='open-fork']"), forkOpener, "an unchanged picker keeps its nodes");
  assert.equal(root.ownerDocument.activeElement, forkOpener, "an unchanged picker keeps focus");
  store.set({ sessionPickerError: "transient" });
  store.set({ sessionPickerError: null });
  assert.equal(root.querySelector(".session-picker"), dialog, "updates keep the dialog, so its entry animation does not replay");
  const sessionDetails = root.querySelector(".session-branch-actions");
  assert.ok(sessionDetails);
  assert.deepEqual([...sessionDetails.querySelectorAll(".session-detail-row")].map(row => [row.querySelector("dt").textContent, row.querySelector("dd").textContent]), [
    ["Repository", "demo"],
    ["Branch", "main"],
    ["Commit", "abcdef12 Initial project commit"],
    ["Workspace", "checkout · /tmp/demo"],
    ["Status", "1 file staged, 2 files unstaged, 1 file untracked"],
  ]);
  assert.match(root.querySelector(".session-picker-actions").textContent, /Session/);
  assert.equal([...root.querySelectorAll(".session-context-heading")].some(node => node.textContent.includes("Workspace")), false);
  assert.ok([...root.querySelectorAll(".session-context-heading")].some(node => node.textContent.includes("Git")));
  assert.equal(root.querySelector("pi-header [data-act='sync-session']"), null, "Sync is no longer a header action");
  assert.equal(root.querySelector(".session-picker [data-act='sync-session']"), null, "Sync is available through slash commands only");
  assert.equal(root.querySelector(".session-picker [data-act='fetch-branches']").textContent, "Fetch");
  root.querySelector(".session-picker [data-act='fetch-branches']").click();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(dom.window.__fetchCalls, 1);
  assert.equal(dom.window.__fetchBody.sessionId, "s1", "a fetch from the panel names its session, so it is logged in that workspace's History");
  assert.match(root.querySelector(".app-toast").textContent, /Fetched Git branches/, "an async result is announced as a toast");
  assert.equal(root.querySelector(".session-picker .session-operation-feed"), null, "no duplicate status line beneath History");
  assert.equal(root.querySelector(".session-branch-actions [data-act='run-hook']"), null);
  const sessionButtons = root.querySelector(".session-picker-session-buttons");
  const checkButton = root.querySelector(".session-picker-actions [data-act='run-hook']");
  const forkButton = root.querySelector(".session-picker-actions [data-act='open-fork']");
  assert.equal(checkButton.textContent, "Check");
  assert.ok(sessionButtons.contains(checkButton));
  assert.equal(forkButton.textContent, "Fork…");
  assert.equal(root.querySelector(".session-picker-actions [data-act='close-session-picker']"), null);
  const gitSection = root.querySelector(".session-branch-actions");
  const sessionSection = root.querySelector(".session-picker-actions");
  assert.ok(sessionSection.compareDocumentPosition(gitSection) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING, "Session comes before Git");
  assert.deepEqual([...gitSection.querySelector(".session-action-row").querySelectorAll("button")].map(button => button.textContent), ["Fetch", "Pull", "Push", "Switch…"], "Switch sits with the other Git commands");
  const feedNow = Date.now() + 1000;
  store.state.operations.unshift({ id: "feed-test", kind: "fetch", title: "Fetch Git branches", sessionId: "s1", status: "running", startedAt: feedNow - 2, events: [{ at: feedNow - 1, type: "phase", message: "Older fetch event" }, { at: feedNow, type: "result", message: "Latest fetch event" }] });
  store.notify("state");
  const runningEntry = root.querySelector(".history-entry.running");
  assert.match(runningEntry.textContent, /Fetch Git branches/, "a running operation is listed at the top of History");
  runningEntry.querySelector(".history-entry-head").click();
  assert.match(root.querySelector(".history-entry.running .history-output").textContent, /Latest fetch event/);
  store.state.operations[0].status = "success";
  store.notify("state");
  assert.deepEqual([...root.querySelectorAll(".session-branch-actions .session-detail-row")].map(row => [row.querySelector("dt").textContent, row.querySelector("dd").textContent]), [
    ["Repository", "demo"],
    ["Branch", "main"],
    ["Commit", "abcdef12 Initial project commit"],
    ["Workspace", "checkout · /tmp/demo"],
    ["Status", "1 file staged, 2 files unstaged, 1 file untracked"],
  ]);
  const syncLabel = () => root.querySelector("pi-header .bar-sub .sync-label");
  assert.equal(syncLabel(), null, "replica sync labels are removed from header");
  root.querySelector("[data-act='close-session-picker']").click();
  // The whole header row is the hit target; its own buttons keep their actions.
  for (const [selector, why] of [["pi-header header.bar", "the header row"], ["pi-header .bar-sub", "blank space on the Git line"], ["pi-header", "a tap left on <pi-header> by a re-render"]]) {
    root.querySelector(selector).dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
    assert.ok(root.querySelector(".session-picker"), `${why} opens the session panel`);
    root.querySelector("[data-act='close-session-picker']").click();
  }
  root.querySelector("pi-header [data-act='files']").click();
  assert.equal(root.querySelector(".session-picker"), null, "the Files toggle does not open the panel");
  root.querySelector("pi-header [data-act='files']").click();
  root.querySelector("pi-header [data-act='sidebar-toggle']").click();
  assert.equal(root.querySelector(".session-picker"), null, "the sidebar toggle does not open the panel");
  root.querySelector("pi-header [data-act='sidebar-toggle']").click();
  root.querySelector("pi-header .bar-title").click();
  assert.ok(root.querySelector(".session-picker"), "the chat header opens the session panel");
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.match(root.querySelector(".session-picker .history-entry-head").textContent, /Setup hook/);
  root.querySelector(".session-picker .history-entry-head").click();
  assert.match(root.querySelector(".history-output").textContent, /installed dependencies/, "a history entry expands in place");
  assert.equal(root.querySelector(".history-entry-head").getAttribute("aria-expanded"), "true");
  root.querySelector("[data-act='close-session-picker']").click();
  assert.equal(root.querySelector("pi-header [data-act='refresh-sync']"), null, "Sync refresh is available through slash commands only");
  const readsBeforeSwitch = dom.window.__transcriptReads || 0;
  applyEvent({ v: 1, seq: 100, sessionId: "s1", type: "session_switched", toSessionId: "s1" });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(dom.window.__transcriptReads, readsBeforeSwitch + 1, "a same-ID catch-up reloads the transcript in place");
  assert.equal(store.state.sessionId, "s1");

  const composer = root.querySelector("pi-composer");
  const textarea = composer.querySelector("textarea");
  textarea.value = "draft kept across transcript reload";
  textarea.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  await openTranscript("s1");
  assert.equal(textarea.value, "draft kept across transcript reload", "transcript reloads keep the draft");
  textarea.value = "";
  textarea.dispatchEvent(new dom.window.Event("input", { bubbles: true }));

  const originalFileReader = globalThis.FileReader;
  let finishFileRead;
  globalThis.FileReader = class {
    readAsDataURL() { finishFileRead = () => { this.result = "data:image/png;base64,Zm9v"; this.onload(); }; }
  };
  const attachmentFile = new dom.window.File(["image"], "draft.png", { type: "image/png" });
  const fileRead = composer.addFiles([attachmentFile]);
  finishFileRead();
  await fileRead;
  globalThis.FileReader = originalFileReader;
  assert.equal(store.draftAttachments("s1").length, 1);
  textarea.value = "attachment draft";
  textarea.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  await composer.send();
  assert.equal(dom.window.__writeRequests.at(-1).body.images[0].data, "Zm9v");
  assert.deepEqual(Object.keys(dom.window.__writeRequests.at(-1).body).sort(), ["clientMessageId", "images", "mode", "text"]);
  assert.equal(store.draftAttachments("s1").length, 0, "a delivered message clears its attachments");
  store.transcript("s1").records = store.transcript("s1").records.filter(record => !record.pending);

  root.querySelector("pi-header [data-act='session-panel']").click();
  assert.equal(root.querySelector("[data-act='run-hook']").textContent, "Check");
  assert.doesNotMatch(root.querySelector(".session-picker").textContent, /Run check/);
  assert.ok(root.querySelector("[data-act='pull-branch']"));
  assert.ok(root.querySelector("[data-act='push-branch']"));
  root.querySelector("[data-act='push-branch']").click();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.match(root.querySelector(".confirm-modal").textContent, /second commit/);
  assert.match(root.querySelector(".confirm-modal").textContent, /first commit/);
  const confirmActions = root.querySelector(".confirm-actions");
  assert.equal(confirmActions.querySelector(":scope > .confirm-button-row .confirm-back").textContent, "Go back");
  assert.equal(confirmActions.querySelector(":scope > .confirm-button-row .confirm-cta").textContent, "Push commits");
  assert.equal(confirmActions.querySelector(":scope > .confirm-progress"), null);
  root.querySelector(".confirm-modal [data-act='go']").click();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(root.querySelector(".confirm-modal"), null);
  root.querySelector("pi-header [data-act='session-panel']").click();
  root.querySelector("[data-act='run-hook']").click();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(root.querySelector(".operation-modal"), null, "hook output stays out of a terminal modal");
  assert.match(root.querySelector(".app-toast:last-child").textContent, /Check finished/);

  // Fork: a step asking for a name and a branch; empty fields use a unique "(fork)" name and its branch.
  state.projects[0].sessions.push({ id: "old-fork", title: "New session (fork)", contextId: "ctx-main", branch: "main", workspacePath: "/tmp/demo", model: "mock/fast", when: "now", streaming: false, children: [] });
  await refreshState();
  root.querySelector("[data-act='open-fork']").click();
  assert.equal(root.querySelector(".session-picker .modal-title").textContent, "Fork session");
  assert.equal(root.querySelector("[data-fork-name]").placeholder, "New session (fork 2)", "the default name is unique among sessions");
  assert.equal(root.querySelector("[data-fork-branch]").placeholder, "feature/new-session-fork-2");
  root.querySelector("[data-act='back-session-picker']").click();
  assert.ok(root.querySelector("[data-act='open-fork']"), "< returns to the main screen");
  root.querySelector("[data-act='open-fork']").click();
  root.querySelector("[data-act='fork-session']").click();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual([dom.window.__forkBody.name, dom.window.__forkBody.branch, dom.window.__forkBody.mode], ["New session (fork 2)", "feature/new-session-fork-2", "fork"]);
  assert.equal(store.state.sessionId, "s-fork", "the copy opens");
  state.projects[0].sessions = state.projects[0].sessions.filter(session => !["old-fork", "s-fork"].includes(session.id));
  await refreshState();
  selectSession("p1", "s1");
  await new Promise(resolve => setTimeout(resolve, 10));

  // Switch: a step listing branches; choosing one moves the session (the dropdown is gone).
  root.querySelector("pi-header [data-act='session-panel']").click();
  root.querySelector("[data-act='open-switch']").click();
  assert.equal(root.querySelector(".session-picker .modal-title").textContent, "Switch branch");
  assert.deepEqual([...root.querySelectorAll(".branch-list .branch-option")].map(button => button.dataset.branch), [
    "main", "develop", "feature/alpha", "feature/beta", "feature/delta", "feature/epsilon", "feature/gamma", "feature/viewer",
  ]);
  assert.equal(root.querySelector(".branch-list [data-branch='main']").disabled, true, "the current branch is not a choice");
  assert.equal(root.querySelector("[data-act='switch-new-branch']").disabled, true);
  const switchBranchInput = root.querySelector("[data-session-new-branch]");
  switchBranchInput.value = "feature/typed";
  switchBranchInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  assert.equal(root.querySelector("[data-act='switch-new-branch']").disabled, false, "naming a new branch enables its switch");
  switchBranchInput.value = "";
  switchBranchInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  root.querySelector(".branch-list [data-branch='develop']").click();
  await new Promise(resolve => setTimeout(resolve, 20));
  await refreshState();
  assert.equal(root.querySelector("[data-act='apply-session-branch'][data-mode='switch']"), null);
  assert.equal(store.findSession("s1", store.state.projects[0].sessions).branch, "develop");
  assert.match(root.querySelector("pi-header .workspace-branch").textContent, /develop/);
  assert.doesNotMatch(root.querySelector("pi-header .workspace-trigger").textContent, /CHECKOUT|WORKTREE/, "the header shows repository, branch, commit and state only");
  assert.match(root.querySelector("pi-header .workspace-branch").textContent, /^demo · develop$/, "a repository session names its repository");
  assert.match(store.state.operations.find(operation => operation.kind === "switch-session").events.at(-1).message, /Switched session s1 to develop/);
  store.state.transcripts.sibling.streaming = false;
  store.notify("transcript");
  store.state.transcripts.sibling.records = [{ id: "om", role: "activity", key: "om", title: "Observational memory", status: "completed" }];
  store.notify("transcript");
  assert.ok(root.querySelector("pi-thread .empty-pi"), "extension activity before the first prompt keeps the greeting");
  store.state.transcripts.sibling.records = [];
  store.notify("transcript");

  store.state.openTree.p1 = false;
  store.notify("state");
  root.querySelector("[data-act='toggle-tree'][data-tree-id='p1']").click();
  assert.equal(store.state.openTree.p1, true);
  root.querySelector("[data-act='session-row'][data-id='sibling']").click();
  assert.equal(store.state.sessionId, "sibling");

  store.state.transcripts.s1 ||= { records: [], streaming: false, seq: -1 };
  store.state.transcripts.s1.streaming = true;
  store.notify("transcript");
  applyEvent({ v: 1, seq: 99, sessionId: "s1", type: "queue_update", followUp: 1 });
  assert.doesNotMatch(root.querySelector(".composer textarea").placeholder, /steering message/);
  applyEvent({ v: 1, seq: 100, sessionId: "s1", type: "turn_end", reason: "done" });
  assert.equal(store.state.queued.s1, undefined);
  assert.equal(send.disabled, false);
  assert.equal(root.querySelector("[data-id='sibling']").classList.contains("streaming"), false);

  const search = root.querySelector(".rail-search");
  search.focus();
  search.value = "d";
  search.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  assert.equal(dom.window.document.activeElement, search);

  const newChat = root.querySelector(".rail [data-act='new-chat']");
  assert.ok(newChat);
  newChat.click();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(store.state.chatId, "c1");
  // The Chats heading opens its menu: new chat, chats that are not open, and the chats worker.
  store.state.endedChats = [{ id: "c0", title: "Old chat", when: "1d ago" }];
  root.querySelector(".chats-head [data-act='chats-menu']").click();
  const chatsMenu = root.querySelector("pi-project-menu .session-picker");
  assert.ok(chatsMenu, "the Chats menu opens");
  assert.match(chatsMenu.textContent, /New chat/);
  assert.match(chatsMenu.textContent, /Not open\s*1/);
  assert.match(chatsMenu.textContent, /Old chat\s*1d ago/);
  assert.doesNotMatch(chatsMenu.textContent, /Past chats|Ended/);
  chatsMenu.querySelector("[data-act='close-project-menu']").click();
  assert.equal(root.querySelector("pi-project-menu .session-picker"), null);

  const projectNew = root.querySelector("[data-act='project-row'] [data-act='project-new-session']");
  assert.ok(projectNew, "the project row has a + for a new session");
  assert.equal(root.querySelector("[data-act='project-row'] .row-ws"), null, "no worker state on the project row");
  dom.window.__holdSetup = true;
  projectNew.click();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(root.querySelector(".session-picker"), null, "a new project session opens without a modal");
  assert.equal(dom.window.__newSessionBody.branch, "main", "new sessions start on main");
  assert.equal(dom.window.__newSessionBody.pull, "background", "main is updated after the session opens");
  assert.equal(store.state.sessionId, "s2");
  assert.equal(root.querySelector("pi-sidebar [data-id='s2']"), null, "a new session is not listed until its first prompt");
  // A backend without the draft flag (preview UI on production data) still hides it.
  const s2 = store.findSession("s2", store.state.projects[0].sessions);
  const titled = s2.title;
  delete s2.draft; s2.title = "New session"; s2.name = null;
  store.notify("state");
  assert.equal(root.querySelector("pi-sidebar [data-id='s2']"), null, "an unnamed 'New session' without a draft flag is hidden");
  s2.draft = true; s2.title = titled;
  assert.equal(dom.window.__setupStarted, true, "setup starts after the returned session is selected");
  assert.equal(dom.window.__setupCalls, 1, "automatic setup uses the existing hook endpoint");
  assert.equal(root.querySelector(".send-btn").disabled, false, "composer remains usable during setup");
  assert.ok(root.querySelector(".bar-operation-hint .operation-dot"), "background setup appears in the title hint");
  assert.equal(root.querySelector(".operation-row-hint"), null, "sidebar operation hints are removed");
  assert.equal(root.querySelector(".operation-modal"), null, "session creation stays non-blocking");
  root.querySelector("pi-header [data-act='session-panel']").click();
  assert.equal(root.querySelector(".bar-operation-hint"), null, "opening the picker removes the title hint space");
  assert.match(root.querySelector(".history-entry.running")?.textContent || "", /Setup/, "running setup is listed in History until it finishes");
  assert.equal(root.querySelector(".session-picker .session-operation-feed"), null);
  root.querySelector("[data-act='close-session-picker']").click();
  openSessionPicker("p1", { mode: "switch", sourceSessionId: "s1" });
  dom.window.__setupFails = true;
  dom.window.__resolveSetup();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(store.state.sessionPicker.sourceSessionId, "s1", "a background setup failure leaves a newer picker open");
  assert.equal(store.state.sessionPickerError, null, "a background setup failure does not leak into another picker");
  assert.match(store.state.error, /http_502|Setup failed/);
  root.querySelector("[data-act='close-session-picker']").click();
  store.set({ error: null });
  dom.window.__holdSetup = false;
  dom.window.__setupFails = false;

  root.querySelector("[data-act='repo-picker']").click();
  await new Promise(resolve => setTimeout(resolve, 10));
  const sourceToggle = root.querySelector("[data-source-toggle]");
  assert.ok(sourceToggle);
  sourceToggle.click();
  assert.ok(root.querySelector("[data-source='github']"));
  root.querySelector("[data-source='github']").click();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.match(root.querySelector("pi-repo-picker").textContent, /bry-guy\/pi-web/);
  dom.window.document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(store.state.repoPickerOpen, false, "Escape closes the repository picker");

  root.querySelector("[data-act='repo-picker']").click();
  await new Promise(resolve => setTimeout(resolve, 10));
  root.querySelector("[data-source-toggle]").click();
  assert.equal(root.querySelector("[data-source='local']"), null, "local repositories are not a source");
  root.querySelector("[data-source='github']").click();
  await new Promise(resolve => setTimeout(resolve, 10));
  const filter = root.querySelector(".modal-filter");
  filter.focus();
  filter.value = "pi-web";
  filter.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  assert.equal(dom.window.document.activeElement, filter);
  root.querySelector("pi-repo-picker [data-repo='bry-guy/pi-web']").click();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(store.state.repoPickerOpen, false, "project picker closes before background setup");
  assert.equal(store.state.operations.find(operation => operation.kind === "create-project")?.status, "success");

  store.state.repositorySources.sources.find(source => source.id === "github").owner = null;
  store.set({ repoPickerOpen: true, repoPickerSource: "github" });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.match(root.querySelector("pi-repo-picker").textContent, /Set a GitHub owner.*or sign in/i);
  root.querySelector("pi-repo-picker [data-act='close']").click();
  await new Promise(resolve => setTimeout(resolve, 10));

  store.set({ view: "settings", settingsCategory: "defaults" });
  assert.match(root.querySelector("pi-settings").textContent, /Default model/);
  assert.match(root.querySelector("pi-settings").textContent, /Default thinking mode/);
  assert.equal(root.querySelector("pi-settings [data-setting='defaultThinkingLevel']").value, "xhigh");
  assert.ok(root.querySelector("pi-settings .settings-path-control > .repos-root-input + [data-act='save-repos-root']"), "the repositories path and its Save wrap as one unit");
  store.set({ settingsCategory: "providers" });
  assert.match(root.querySelector("pi-settings").textContent, /Anthropic/);
  for (const button of root.querySelectorAll("pi-settings .provider-actions [data-auth-login]")) assert.equal(button.title, button.textContent, "a login button's full label survives an ellipsis");
  const providerRows = [...root.querySelectorAll("pi-settings .provider-row")].map(row => [row.querySelector(".sr-title").textContent, row.querySelector(".provider-actions")?.textContent.trim()]);
  assert.deepEqual(providerRows, [["Claude", "Sign out"], ["Anthropic", "Add key"], ["OpenAI", "Add key"]], "a subscription and an API key for one provider are separate rows, each with one action");
  assert.doesNotMatch(root.querySelector("pi-settings").textContent, /Default model/, "only the active category renders");
  {
    const settingsEl = root.querySelector("pi-settings");
    settingsEl.flow = {
      id: "f-ultra",
      state: "waiting_input",
      notification: { type: "auth_url", url: "https://accounts.google.com/o/oauth2/v2/auth?state=x", instructions: "Complete authentication in your browser." },
      notices: [{ type: "info", message: "Google Unpaid Services terms apply.", links: [{ label: "Unpaid Services terms", url: "https://ai.google.dev/gemini-api/terms#unpaid-services" }] }],
      prompt: { id: "p_1", type: "text", message: "Continue with Google.", placeholder: "http://127.0.0.1:38259/oauth2callback" },
    };
    settingsEl.render();
    const card = settingsEl.querySelector(".auth-flow-card");
    const links = [...card.querySelectorAll(".auth-note a")].map(a => [a.textContent, a.getAttribute("href")]);
    assert.deepEqual(links, [
      ["Open authorization page", "https://accounts.google.com/o/oauth2/v2/auth?state=x"],
      ["Unpaid Services terms", "https://ai.google.dev/gemini-api/terms#unpaid-services"],
    ]);
    assert.match(card.textContent, /Google Unpaid Services terms apply\./);
    assert.match(card.querySelector(".auth-prompt label").textContent, /localhost page that won't load/);
    settingsEl.flow = null;
    settingsEl.render();
  }
  store.set({ settingsCategory: "pi" });
  assert.doesNotMatch(root.querySelector("pi-settings").textContent, /Pi profile & extensions/);
  assert.match(root.querySelector("pi-settings").textContent, /Dotfiles profile/);
  assert.match(root.querySelector("pi-settings").textContent, /Optional: enter a local path or HTTPS URL/);
  assert.doesNotMatch(root.querySelector("pi-settings").textContent, /configured GitHub user's|Automatic GitHub dotfiles profile/);
  const settingsText = root.querySelector("pi-settings").textContent;
  assert.doesNotMatch(settingsText, /1Password/);
  assert.equal(root.querySelector("[data-onepassword-token]"), null);
  assert.equal(root.querySelector("[data-act='connect-onepassword']"), null);
  assert.equal(root.querySelector("[data-act='disconnect-onepassword']"), null);
  root.querySelector("pi-settings .settings-link[data-settings-category='skills']").click();
  assert.match(root.querySelector("pi-settings").textContent, /todo-discipline/, "Skills opens a page listing each skill");
  root.querySelector("pi-settings .settings-sub-back").click();
  assert.equal(store.state.settingsCategory, "pi", "Back returns to the Pi page");
  assert.equal(root.querySelector("[data-setting='piProfile']").value, "https://github.com/bry-guy/dotfiles");
  assert.match(root.querySelector("[data-setting='piPackages']").value, /npm:context-mode/);
  const applyProfile = root.querySelector("pi-settings [data-act='save-pi-configuration']");
  assert.ok(applyProfile);
  assert.equal(applyProfile.textContent, "Save & reload");
  assert.equal(root.querySelector("pi-settings [data-act='refresh-pi-configuration']"), null);
  applyProfile.click();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.match(root.querySelector("pi-settings").textContent, /Pi profile applied/);
  store.set({ settingsCategory: "providers" });
  assert.match(root.querySelector("pi-settings").textContent, /OpenAI API key/);
  store.set({ settingsCategory: "pi" });
  assert.doesNotMatch(root.querySelector("pi-settings").textContent, /GitHub OAuth client ID/);
  assert.doesNotMatch(root.querySelector("pi-settings").textContent, /Agent endpoint|Streaming over SSE|Mode/);

  state.piConfiguration = {
    config: { profile: null, profileSource: "disabled", packages: ["npm:kept"], extensions: ["./kept.ts"] },
    profile: { status: "none", source: null, error: null },
    warnings: [],
    runtime: null,
  };
  store.set({ piConfiguration: state.piConfiguration, view: "settings", settingsCategory: "pi" });
  assert.equal(root.querySelector("[data-setting='piProfile']").value, "");
  root.querySelector("pi-settings [data-act='save-pi-configuration']").click();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(dom.window.__settingsPatches.at(-1).pi, {
    profile: null,
    profileSource: "disabled",
    packages: ["npm:kept"],
    extensions: ["./kept.ts"],
  });

  store.set({ settingsCategory: "repositories" });
  root.querySelector("pi-settings [data-act='save-repository-settings']").click();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.match(root.querySelector("pi-settings").textContent, /Repository settings saved/);
  assert.equal(store.state.operations.some(operation => operation.kind === "repository-settings"), false);
  store.state.repositorySources.sources.find(source => source.id === "github").configured = true;
  root.querySelector("pi-settings [data-act='open-github-picker']").click();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.match(root.querySelector("pi-repo-picker").textContent, /TEST-CODE/, "Settings sign-in begins GitHub Device Flow directly");
  root.querySelector("pi-repo-picker [data-github-cancel]").click();
  await new Promise(resolve => setTimeout(resolve, 10));
  root.querySelector("pi-repo-picker [data-act='close']").click();
  await new Promise(resolve => setTimeout(resolve, 10));

  state.repositorySources.sources.find(source => source.id === "github").configured = true;
  state.settings.githubOwner.value = null;
  await refreshState();
  dom.window.__settingsPatches = [];
  const piOperationsBeforeLogin = store.state.operations.filter(operation => operation.kind === "pi-profile").length;
  const githubOwnerRefreshed = new Promise((resolve, reject) => {
    let unsubscribe;
    const timer = setTimeout(() => {
      unsubscribe?.();
      reject(new Error("GitHub login did not refresh the owner"));
    }, 1000);
    unsubscribe = store.subscribe(what => {
      if (what !== "state" || store.state.settings?.githubOwner?.value !== "logged-owner") return;
      clearTimeout(timer);
      unsubscribe();
      resolve();
    });
  });
  dom.window.__githubLoginComplete = true;
  root.querySelector("pi-settings [data-act='open-github-picker']").click();
  await githubOwnerRefreshed;
  assert.equal(state.settings.githubOwner.value, "logged-owner");
  assert.equal(store.state.settings.githubOwner.value, "logged-owner");
  assert.deepEqual(dom.window.__settingsPatches, [{ githubOwner: "logged-owner" }]);
  assert.equal(store.state.operations.filter(operation => operation.kind === "pi-profile").length, piOperationsBeforeLogin);
  await root.querySelector("pi-repo-picker").dismiss();
  dom.window.__githubLoginComplete = false;
  store.set({ settingsCategory: "defaults" });
  const defaultToggle = root.querySelector("pi-settings pi-model-picker[data-mode='default'] [data-model-toggle]");
  defaultToggle.focus();
  defaultToggle.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  assert.equal(dom.window.document.activeElement?.hasAttribute("data-model-automatic"), true, "Automatic is first in keyboard navigation");
  defaultToggle.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  assert.equal(store.state.view, "settings", "closing the model picker does not leave Settings");
  root.querySelector("pi-settings [data-act='close-settings']").click();
  assert.equal(store.state.view, "chat", "Settings closes back to chat with its close control");
  store.set({ view: "settings" });
  dom.window.document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  assert.equal(store.state.view, "chat", "Escape closes Settings");

  // Usage: accounts show as they come in, and a check under way is asked about again.
  {
    const priorFetch = globalThis.fetch;
    const asked = [];
    const claude = { id: "claude", name: "Claude", account: "m***@example.com", windows: [{ label: "Session", usedPercent: 28, resetAt: new Date(Date.now() + 90.5 * 60_000).toISOString() }, { label: "Weekly", usedPercent: 99.8 }] };
    const codex = { id: "codex", name: "Codex", plan: "Free", windows: [], error: "Not signed in" };
    const replies = [{ state: "checking", installed: true, providers: [claude] }, { state: "ready", installed: true, providers: [claude, codex] }];
    globalThis.fetch = async (input, options) => {
      if (!String(input).startsWith("/api/usage")) return priorFetch(input, options);
      asked.push(String(input));
      return json(replies.length > 1 ? replies.shift() : replies[0]);
    };
    try {
      store.set({ view: "settings", settingsCategory: "usage" });
      const page = root.querySelector("pi-settings");
      assert.match(page.textContent, /Checking your accounts/);
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.deepEqual([...page.querySelectorAll(".usage-window")].map(el => el.textContent.replace(/\s+/g, " ").trim()), ["Session72% left · resets in 1h 30m", "Weekly<1% left"]);
      assert.ok(page.querySelectorAll(".usage-window")[1].classList.contains("low"));
      for (let i = 0; i < 100 && page.querySelectorAll(".usage-provider").length < 2; i++) await new Promise(resolve => setTimeout(resolve, 30));
      assert.match(page.textContent, /Codex.*Free.*Not signed in/s);
      page.querySelector("[data-act='refresh-usage']").click();
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.deepEqual(asked, ["/api/usage", "/api/usage", "/api/usage?refresh=1"]);
    } finally { globalThis.fetch = priorFetch; }
  }

  // Settings pages open at their hash; Workers lists and acts on live workers.
  dom.window.__workers = {
    usageAvailable: false,
    workspaces: [
      { name: "app", repository: "bry-guy/app", state: "running", keepAwake: true, busy: false, lastUsed: Date.now() - 60_000, resources: { requests: { cpu: "250m", memory: "512Mi" }, limits: { cpu: null, memory: "4Gi" } }, usage: null, grant: { name: "operator", description: "", namespace: "ops", serviceAccount: "op", egress: "open", env: ["OP_TOKEN"] } },
      { name: "scratch", repository: "bry-guy/scratch", state: "sleeping", keepAwake: false, busy: false, lastUsed: null, resources: null, usage: null, grant: null },
    ],
  };
  store.set({ view: "settings", settingsCategory: "workers" });
  assert.equal(dom.window.location.hash, "#settings/workers");
  await new Promise(resolve => setTimeout(resolve, 10));
  const workersPage = () => root.querySelector("pi-settings").textContent;
  assert.match(workersPage(), /Never put to sleep automatically/);
  assert.match(workersPage(), /OP_TOKEN/, "grants show env variable names");
  assert.match(workersPage(), /n\/a/, "usage is n/a without live metrics");
  assert.equal(root.querySelector("[data-act='reload-worker'][data-name='scratch']").disabled, true, "a sleeping worker cannot reload");
  root.querySelector("[data-act='restart-worker'][data-name='app']").click();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(store.state.confirm?.type, "restartWorker");
  root.querySelector("pi-confirm [data-act='go']").click();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(dom.window.__workerCalls.at(-1), { name: "app", action: "restart", body: {} });
  assert.equal(store.state.confirm, null, "a finished restart closes its dialog");

  dom.window.__workerError = "workspace_busy";
  root.querySelector("[data-act='reset-worker'][data-name='app']").click();
  const resetGo = () => root.querySelector("pi-confirm [data-act='go']");
  assert.equal(resetGo().disabled, true, "reset waits for the worker name");
  const typed = root.querySelector("pi-confirm [data-confirm-typed]");
  typed.value = "app";
  typed.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  assert.equal(resetGo().disabled, false);
  resetGo().click();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(dom.window.__workerCalls.at(-1), { name: "app", action: "reset", body: { confirm: "app" } });
  assert.match(root.querySelector("pi-confirm .confirm-error").textContent, /This worker is busy/, "a refused reset explains why");
  dom.window.__workerError = null;
  store.set({ confirm: null });

  root.querySelector("[data-act='reload-all-workers']").click();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.match(workersPage(), /scratch: This worker is busy/, "reload all reports each worker");

  dom.window.history.replaceState(null, "", "#settings/sync");
  dom.window.dispatchEvent(new dom.window.PopStateEvent("popstate"));
  assert.equal(store.state.settingsCategory, "sync", "Back and forward move between category hashes");
  store.set({ settingsCategory: null });

  store.set({
    model: "mock/fast",
    requestedModel: "anthropic/claude-opus-5-5",
    modelFallback: true,
    modelUnavailable: false,
  });
  const fallbackPicker = root.querySelector("pi-model-picker[data-mode='session']");
  fallbackPicker.open = true;
  fallbackPicker.render();
  assert.match(fallbackPicker.querySelector("[data-model-toggle]").textContent, /Mock Fast/);
  assert.match(fallbackPicker.querySelector(".model-unavailable").textContent, /claude-opus-5-5 is unavailable/);
  assert.match(fallbackPicker.querySelector(".model-unavailable").textContent, /Using Mock Fast/);
  fallbackPicker.close();

  // A remote chat lists its machine's models; a machine that can't list them falls back to pi-web's, with a note.
  const remotePicker = dom.window.document.createElement("pi-model-picker");
  dom.window.document.body.append(remotePicker);
  const localPicks = { remoteSessionId: store.state.remoteSessionId, model: store.state.model };
  const openFor = async id => {
    remotePicker.close();
    store.set({ remoteSessionId: id, model: "antigravity/neon" });
    remotePicker.open = true;
    remotePicker.render();
    assert.match(remotePicker.querySelector(".model-list").textContent, /Loading models/);
    await new Promise(resolve => setTimeout(resolve, 20));
    return [...remotePicker.querySelectorAll("[data-model]")].map(option => option.dataset.model);
  };
  assert.deepEqual(await openFor("rm-new"), ["antigravity/neon"]);
  assert.match(remotePicker.querySelector("[data-model-toggle]").textContent, /Gemini Neon/);
  assert.deepEqual(await openFor("rm-old"), store.state.models.map(m => m.id));
  assert.match(remotePicker.querySelector(".model-unavailable").textContent, /newer pi-sync on tau/);
  remotePicker.remove();
  store.set(localPicks);

  root.querySelector(".model-chip").click();
  assert.ok(root.querySelector(".model-popover"));
  assert.equal(dom.window.__localModelFetches || 0, 0, "a local chat never asks a machine for models");
  assert.deepEqual([...root.querySelectorAll("pi-model-picker[data-mode='session'] [data-model]")].map(option => option.dataset.model), store.state.models.map(m => m.id));
  root.querySelector(".model-option[data-model='mock/smart']").click();
  assert.equal(store.state.model, "mock/smart");

  const picker = root.querySelector("pi-model-picker[data-mode='session']");
  picker.open = true;
  picker.render();
  picker.querySelector("[data-model-toggle]").getBoundingClientRect = () => ({ top: 260, bottom: 292, right: 360 });
  Object.defineProperty(dom.window, "innerHeight", { value: 300, configurable: true });
  picker.positionPopover();
  assert.ok(Number.parseInt(picker.querySelector(".model-list").style.maxHeight, 10) <= 220);
  assert.ok(Number.parseInt(picker.querySelector(".model-popover").style.maxHeight, 10) <= 276);

  const sessionRow = root.querySelector("[data-id='s1']");
  sessionRow.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  assert.equal(store.state.sessionId, "s1");

  root.querySelector("pi-header [data-act='files']").click();
  await new Promise(resolve => setTimeout(resolve, 10));
  let fileTarget = root.querySelector(".file-target");
  assert.ok(root.querySelector(".file-tree-target"));
  assert.equal(fileTarget.getAttribute("aria-label"), "Diff target");
  assert.equal(fileTarget.value, "origin");
  assert.match(fileTarget.selectedOptions[0].textContent, /vs origin/);
  assert.ok(root.querySelector("pi-files [data-file='README.md']"));
  assert.ok(root.querySelector("pi-files .file-row.status-new[data-file='new.js']"));
  const initialFileRow = root.querySelector("pi-files [data-file='README.md']");
  const initialFileCalls = dom.window.__fileListCalls;
  await refreshState();
  assert.equal(dom.window.__fileListCalls, initialFileCalls, "state refresh does not invalidate the file tree");
  assert.equal(root.querySelector("pi-files [data-file='README.md']"), initialFileRow, "state refresh preserves the file tree DOM");
  await root.ensureFiles(true);
  assert.equal(dom.window.__fileListCalls, initialFileCalls + 1, "explicit file revalidation still runs");
  assert.equal(root.querySelector("pi-files [data-file='README.md']"), initialFileRow, "unchanged file data does not replace the tree DOM");
  fileTarget = root.querySelector(".file-target");
  fileTarget.value = "primary";
  fileTarget.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(store.state.fileTarget, "primary");
  const readmeRow = root.querySelector("pi-files [data-file='README.md']");
  assert.ok(readmeRow);
  assert.equal(readmeRow.classList.contains("status-modified"), false);
  assert.ok(root.querySelector("pi-files .file-row.status-new[data-file='new.js']"));
  assert.ok(root.querySelector("pi-files .file-row.status-removed"));
  assert.ok(root.querySelector("pi-files .file-row.dir.status-modified[data-dir='src']"));
  root.querySelector("pi-files [data-dir='src']").click();
  assert.ok(root.querySelector("pi-files [data-file='src/untouched.js']"));
  assert.ok(root.querySelector("pi-files .file-row.status-modified[data-file='src/app.js']"));
  const treeScroll = root.querySelector(".files-scroll");
  treeScroll.scrollTop = 37;
  treeScroll.dispatchEvent(new dom.window.Event("scroll", { bubbles: true }));
  // A file replaces the chat pane in place: the tree stays beside it and Back returns to the chat.
  root.querySelector("pi-files [data-file='src/app.js']").click();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(store.state.filePath, "src/app.js");
  assert.equal(root.querySelector("[data-screen='chat']").classList.contains("covered"), true);
  assert.equal(root.querySelector("[data-screen='file']").classList.contains("hidden"), false);
  assert.equal(dom.window.location.hash, "#file/src%2Fapp.js");
  assert.ok(root.querySelector("pi-files .files"), "the file tree stays beside the file");
  assert.equal(root.querySelector(".file-viewer"), null, "files are a pane, not a modal");
  assert.equal(dom.window.document.activeElement?.getAttribute("aria-label"), "Back to chat");
  assert.equal(root.querySelector("pi-file-view .file-target"), null);
  assert.equal(root.querySelector("pi-file-view .file-section-head")?.textContent, "Diff");
  assert.match(root.querySelector(".file-diff-body")?.textContent || "", /const answer/);
  assert.match(root.querySelector(".file-diff-meta")?.textContent || "", /vs main/);
  root.querySelector("[data-act='close-file']").click();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(store.state.filePath, null);
  assert.equal(root.querySelector("[data-screen='chat']").classList.contains("covered"), false);
  assert.equal(root.querySelector("pi-files [data-act='close']").getAttribute("aria-label"), "Collapse files");
  assert.equal(root.querySelector(".files-scroll").scrollTop, 37, "the tree keeps its scroll position");
  fileTarget = root.querySelector(".file-target");
  fileTarget.value = "origin";
  fileTarget.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(root.querySelector("pi-files [data-file='README.md']"));
  root.querySelector("pi-files [data-file='src/app.js']").click();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(root.querySelector(".file-code .hljs-keyword"));
  assert.equal(root.querySelector(".file-diff-body"), null);
  const viewerScroll = root.querySelector(".file-view-scroll");
  viewerScroll.scrollTop = 73;
  viewerScroll.dispatchEvent(new dom.window.Event("scroll", { bubbles: true }));
  assert.equal(viewerScroll.scrollTop, 73);
  dom.window.document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(store.state.filePath, null, "Escape returns to chat");
  root.querySelector("pi-files [data-file='src/app.js']").click();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(root.querySelector(".file-view-scroll").scrollTop, 73, "reopening restores the file's scroll position");
  root.querySelector("[data-act='close-file']").click();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(store.state.filePath, null);
  // Dot-names sort first among folders and among files.
  assert.deepEqual([...root.querySelectorAll("pi-files .files-scroll > .file-row")].map(row => row.querySelector(".fname").textContent), [".github", "src", "app.js", ".env", "new.js", "README.md"]);
  root.querySelector("pi-files [data-act='close']").click();

  // Files opens, closes and opens again with the same tree: an identical reopen used to stay empty.
  const filesToggle = () => root.querySelector("pi-header [data-act='files']");
  filesToggle().click();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(root.querySelector("pi-files [data-file='README.md']"), "Files opens");
  filesToggle().click();
  assert.equal(root.querySelector("pi-files .files"), null, "Files closes");
  filesToggle().click();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(root.querySelector("pi-files [data-file='README.md']"), "Files opens again");
  root.querySelector("pi-files [data-file='src/app.js']").click();
  await new Promise(resolve => setTimeout(resolve, 10));
  filesToggle().click();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(store.state.filePath, null);
  assert.equal(dom.window.location.hash, "", "closing Files leaves the #file/ address");
  filesToggle().click();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(root.querySelector("pi-files [data-file='README.md']"), "Files opens after closing it over a file");
  // On a phone the tree covers the chat: "Back to chat" from a file closes both.
  dom.setNarrowViewport(true);
  root.querySelector("pi-files [data-file='src/app.js']").click();
  await new Promise(resolve => setTimeout(resolve, 10));
  root.querySelector("[data-act='close-file']").click();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(store.state.filePath, null);
  assert.equal(store.state.filesOpen, false, "phone Back to chat lands on the chat, not the tree");
  dom.setNarrowViewport(false);
  filesToggle().click();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(root.querySelector("pi-header [data-act='files'] svg path:last-child").getAttribute("d"), "m11.4 4-2.8 12", "the Files toggle is a </> code symbol");

  // Settings → Appearance → Show hidden files (on by default) hides dot-names from the tree.
  assert.equal(store.state.showHiddenFiles, true);
  store.set({ view: "settings", settingsCategory: "appearance" });
  const hiddenSwitch = root.querySelector("pi-settings [data-act='toggle-hidden-files']");
  assert.equal(hiddenSwitch.getAttribute("aria-checked"), "true");
  globalThis.localStorage = dom.window.localStorage;
  hiddenSwitch.click();
  delete globalThis.localStorage;
  assert.equal(store.state.showHiddenFiles, false);
  assert.equal(dom.window.localStorage.getItem("pi-show-hidden-files"), "false", "the choice is stored in this browser");
  assert.equal(root.querySelector("pi-settings [data-act='toggle-hidden-files']").getAttribute("aria-checked"), "false");
  store.set({ view: "chat", settingsCategory: null });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(root.querySelector("pi-files [data-dir='.github']"), null, "hidden folders are left out");
  assert.equal(root.querySelector("pi-files [data-file='.env']"), null, "hidden files are left out");
  assert.ok(root.querySelector("pi-files [data-file='README.md']"));
  store.set({ view: "settings", settingsCategory: "appearance" });
  root.querySelector("pi-settings [data-act='toggle-hidden-files']").click();
  store.set({ view: "chat", settingsCategory: null });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(root.querySelector("pi-files [data-dir='.github']"), "turning the setting back on shows them again");
  root.querySelector("pi-files [data-act='close']").click();

  const sidebar = root.querySelector("pi-sidebar");
  root.querySelector("pi-header [data-act='sidebar-toggle']").click();
  assert.equal(store.state.railOpen, false);
  assert.equal(sidebar.querySelector("aside.rail").classList.contains("rail-collapsed"), true, "collapsing hides the list pane while keeping the icon rail pinned");
  assert.ok(sidebar.querySelector(".room-rail [data-side='inbox']"), "room rail stays accessible when collapsed");
  root.querySelector("pi-header [data-act='sidebar-toggle']").click();
  assert.equal(store.state.railOpen, true);
  assert.equal(sidebar.querySelector("aside.rail").classList.contains("rail-collapsed"), false);
  assert.equal(sidebar.querySelector("[data-act='projects']"), null, "projects has no separate navigation entry");
  assert.equal(root.querySelector("[data-screen='projects']"), null, "projects has no separate screen");
  store.set({ view: "chat" });

  applyEvent({ v: 1, seq: 101, sessionId: "sibling", type: "user_record", record: { id: "u-sibling", role: "user", text: "recent sibling" } });
  assert.equal(store.state.projects[0].sessions[0].id, "sibling");

  textarea.value = "foo";
  textarea.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  root.querySelector("[data-id='sibling']").click();
  assert.equal(textarea.value, "", "a different session starts with its own draft");
  root.querySelector("[data-id='s1']").click();
  assert.equal(textarea.value, "foo", "returning to a session restores its draft");
  const shiftEnter = new dom.window.KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true, cancelable: true });
  textarea.dispatchEvent(shiftEnter);
  assert.equal(shiftEnter.defaultPrevented, false, "desktop Shift+Enter inserts a newline");
  assert.equal(store.transcript("s1").records.some(record => record.pending), false);
  const composingEnter = new dom.window.KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true });
  textarea.dispatchEvent(composingEnter);
  assert.equal(composingEnter.defaultPrevented, false, "IME Enter confirms composition without sending");

  dom.setNarrowViewport(true);
  const mobileEnter = new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
  textarea.dispatchEvent(mobileEnter);
  assert.equal(mobileEnter.defaultPrevented, false, "mobile Enter inserts a newline");
  assert.equal(store.transcript("s1").records.some(record => record.pending), false, "mobile Enter does not send");

  dom.setNarrowViewport(false);
  const desktopEnter = new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
  textarea.dispatchEvent(desktopEnter);
  assert.equal(desktopEnter.defaultPrevented, true, "desktop Enter sends");
  assert.equal(store.transcript("s1").records.some(record => record.pending), true);
  while (composer.sendingIds.has("s1")) await new Promise(resolve => setImmediate(resolve));

  dom.setNarrowViewport(true);
  const pendingBeforeButton = store.transcript("s1").records.filter(record => record.pending).length;
  textarea.value = "mobile button send";
  textarea.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  composer.querySelector(".send-btn").click();
  assert.equal(store.transcript("s1").records.filter(record => record.pending).length, pendingBeforeButton + 1);
  while (composer.sendingIds.has("s1")) await new Promise(resolve => setImmediate(resolve));
  // Landscape phone: a tap on the transcript hides the chrome and another brings it back; buttons don't count.
  textarea.blur();
  const shell = root.querySelector(".shell");
  const transcriptPad = root.querySelector("[data-screen='chat'] .col-pad");
  transcriptPad.click();
  assert.equal(shell.classList.contains("immersive"), true);
  const transcriptButton = dom.window.document.createElement("button");
  transcriptPad.append(transcriptButton);
  transcriptButton.click();
  transcriptButton.remove();
  assert.equal(shell.classList.contains("immersive"), true, "buttons don't toggle reading mode");
  transcriptPad.click();
  assert.equal(shell.classList.contains("immersive"), false);
  dom.setNarrowViewport(false);
  transcriptPad.click();
  assert.equal(shell.classList.contains("immersive"), false, "only in landscape on a phone");
  store.set({ railOpen: true });
  root.onOrientation({ matches: true });
  assert.equal(store.state.railOpen, false, "turning a phone sideways collapses the sidebar");
  store.set({ railOpen: true });

  textarea.value = "/";
  textarea.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(composer.querySelector(".command-popover").classList.contains("hidden"), false);
  textarea.value = "/na";
  textarea.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(composer.querySelectorAll(".command-option").length, 1);
  assert.match(composer.querySelector(".command-option").textContent, /\/name/);
  composer.querySelector(".command-option").click();
  assert.equal(textarea.value, "/name ");

  store.state.transcripts.s1 = {
    records: [{ id: "md1", role: "assistant", text: "## A readable reply\n\nA **bold** point and `inline code`.\n\n- one\n- two", streaming: true }],
    streaming: true,
    seq: 101,
  };
  store.set({ chatId: null, projectId: "p1", sessionId: "s1", view: "chat" });
  assert.equal(root.querySelector(".markdown-content h2")?.textContent, "A readable reply");
  assert.equal(root.querySelector(".markdown-content strong")?.textContent, "bold");
  assert.equal(root.querySelectorAll(".markdown-content li").length, 2);
  applyEvent({ v: 1, seq: 102, sessionId: "s1", type: "text_delta", messageId: "md1", delta: "\n\n> Streaming stays formatted." });
  for (let i = 0; i < 100 && !/stays formatted/.test(root.querySelector(".markdown-content blockquote")?.textContent || ""); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.match(root.querySelector(".markdown-content blockquote")?.textContent || "", /Streaming stays formatted/);
  assert.ok(root.querySelector(".fresh-text"), "new words fade in");

  // The app was away while the reply finished and the queued message was answered: the chat plays it in order.
  store.state.queued.s1 = { steering: ["And then?"], followUp: [] };
  store.notify("transcript");
  await new Promise(resolve => setTimeout(resolve, 40));
  delete store.state.queued.s1;
  store.state.transcripts.s1 = {
    records: [{ id: "md1", role: "assistant", text: `${store.transcript("s1").records[0].text}\n\nThe end.` }, { id: "u-next", role: "user", text: "And then?" }, { id: "md2", role: "assistant", text: "Then this." }],
    streaming: false, seq: 102, scrollToLatest: false,
  };
  store.notify("transcript");
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(root.querySelector(".queued-msg")?.textContent, "And then?", "still queued while the reply before it finishes");
  assert.doesNotMatch(root.querySelector("pi-thread").textContent, /Then this/);
  assert.ok(root.querySelector(".busy-row"));
  for (let i = 0; i < 300 && root.querySelector(".busy-row"); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(root.querySelector(".queued-msg"), null);
  assert.match(root.querySelector("pi-thread").textContent, /The end\.\s*And then\?\s*Then this\./);

  store.state.unread = {};
  store.set({ view: "settings" });
  applyEvent({ v: 1, seq: 103, sessionId: "sibling", type: "turn_end", reason: "done" });
  assert.equal(store.state.unread.sibling, true);
  store.set({ view: "chat", projectId: "p1", sessionId: "sibling", chatId: null });
  store.markRead("sibling");
  assert.equal(store.state.unread.sibling, undefined);

  // A reply that ends out of sight is unread, even in the open session, until the user touches the conversation.
  let turnSeq = 104;
  const turn = (type, extra = {}) => applyEvent({ v: 1, seq: turnSeq++, sessionId: "sibling", type, ...extra });
  store.set({ drawerOpen: true });
  turn("turn_end", { reason: "done" });
  assert.equal(store.state.unread.sibling, true, "the sidebar covers it");
  store.set({ drawerOpen: false });
  assert.equal(store.state.unread.sibling, true, "showing it is not reading it");
  root.querySelector("pi-thread").dispatchEvent(new window.Event("pointerdown", { bubbles: true }));
  assert.equal(store.state.unread.sibling, undefined);
  turn("turn_end", { reason: "done" });
  assert.equal(store.state.unread.sibling, undefined, "on screen it is read as it arrives");
  // A turn whose end was missed is found when the server next lists its sessions.
  store.set({ view: "settings" });
  turn("turn_start");
  store.transcript("sibling").streaming = false;
  store.noteFinished();
  assert.equal(store.state.unread.sibling, true);
  store.markRead("sibling");
  store.noteFinished();
  assert.equal(store.state.unread.sibling, undefined, "found once");
  store.set({ view: "chat" });
  turn("turn_start");
  store.transcript("sibling").streaming = false;
  store.noteFinished();
  assert.equal(store.state.unread.sibling, undefined, "on screen, its turn_end may be just behind");
  store.noteFinished({ refresh: true });
  assert.equal(store.state.unread.sibling, true, "it ended while the page was away");
  store.markRead("sibling");

  // Project-level actions live in the Project menu, opened by clicking the sidebar's project row; the session menu keeps per-conversation ones.
  store.set({ view: "chat", projectId: "p1", sessionId: "s1", chatId: null, railOpen: true, query: "" });
  root.querySelector("pi-header [data-act='session-panel']").click();
  assert.equal(root.querySelector("pi-session-picker [data-act='end-idle']"), null, "End idle is not a session action");
  assert.equal(root.querySelector("pi-session-picker .worker-card"), null, "the worker is not in the session menu");
  assert.equal(root.querySelector("pi-session-picker [data-act='delete-branch']")?.textContent, "Delete branch");
  assert.equal(root.querySelector("pi-session-picker [data-act='open-project-menu']"), null, "no Project entry in the session menu");
  root.querySelector("[data-act='close-session-picker']").click();
  const wasOpen = !!store.state.openTree.p1;
  root.querySelector("pi-sidebar [data-act='project-row'][data-id='p1']").click();
  assert.equal(!!store.state.openTree.p1, !wasOpen, "clicking the project row toggles expand/collapse");
  assert.equal(store.state.projectMenu, null);
  root.querySelector("pi-sidebar [data-act='project-menu'][data-id='p1']").click();
  assert.equal(root.querySelector("pi-project-menu [data-act='end-idle']").textContent, "Close idle");
  assert.ok(root.querySelector("pi-project-menu [data-act='remove-project']"));
  root.querySelector("pi-project-menu [data-act='close-project-menu']").click();
  store.state.projects[0].closed = [{ id: "old1", title: "Old work", when: "2d", sync: "synced", updatedAt: 1 }];
  store.notify("state");
  assert.equal(root.querySelector("pi-sidebar [data-act='toggle-ended']"), null, "the sidebar has no Ended list");
  root.querySelector("pi-sidebar [data-act='project-menu'][data-id='p1']").click();
  assert.ok(store.state.projectMenu, "clicking the project menu button opens the Project menu");
  assert.equal(store.state.sessionId, "s1", "and does not start a new session");
  // A conversation that is not open previews first, like a History entry; Open appears only under the preview.
  assert.match(root.querySelector("pi-project-menu").textContent, /Not open\s*1/);
  assert.doesNotMatch(root.querySelector("pi-project-menu").textContent, /Past sessions|Ended|End idle/, "a closed conversation has not ended");
  assert.equal(root.querySelector("pi-project-menu [data-act='open-closed']"), null, "no Open before a preview");
  const pastRow = root.querySelector("pi-project-menu [data-act='toggle-preview'][data-key='closed:old1']");
  assert.match(pastRow.textContent, /Old work/);
  assert.equal(pastRow.querySelector("small").textContent, "2d", "its age");
  dom.window.__transcriptResponse = { sessionId: "old1", seq: 0, streaming: false, records: [{ id: "u", role: "user", text: "Old question" }, { id: "a", role: "assistant", text: "Old answer" }, { id: "t", role: "tool", tool: "bash" }] };
  pastRow.click();
  await new Promise(resolve => setTimeout(resolve, 20));
  delete dom.window.__transcriptResponse;
  assert.equal(root.querySelector("pi-project-menu [data-key='closed:old1']").getAttribute("aria-expanded"), "true");
  assert.deepEqual([...root.querySelectorAll("pi-project-menu .convo-preview-msg p")].map(node => node.textContent), ["Old question", "Old answer"], "the preview shows the conversation's messages");
  assert.ok(root.querySelector("pi-project-menu .convo-preview [data-act='open-closed'][data-id='old1']"), "Open sits under the preview");
  root.querySelector("pi-project-menu [data-key='closed:old1']").click();
  assert.equal(root.querySelector("pi-project-menu .convo-preview"), null, "clicking the row again hides it");
  root.querySelector("pi-project-menu [data-act='remove-project']").click();
  assert.equal(store.state.confirm?.type, "removeProject");
  const pressEscape = () => dom.window.document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  store.set({ projectMenu: { projectId: "p1" } });
  pressEscape();
  assert.equal(store.state.confirm, null, "Esc closes the confirmation first");
  assert.ok(store.state.projectMenu);
  pressEscape();
  assert.equal(store.state.projectMenu, null, "then the Project menu");
  root.querySelector("pi-header [data-act='session-panel']").click();
  root.querySelector("pi-session-picker").showScreen("fork");
  pressEscape();
  assert.equal(store.state.sessionPicker?.screen, "main", "a session-panel step goes back first");
  pressEscape();
  assert.equal(store.state.sessionPicker, null, "then the session panel closes");
  delete store.state.projects[0].closed;

  // A pi project: project-level sessions in its menu, repository sessions behind a drill-through into each repository.
  const folder = { id: "pp-eco", kind: "folder", name: "eco", group: "eco", branches: [], contexts: [{ id: "folder", kind: "folder", branch: null, path: "/w/eco" }], sessions: [{ id: "f1", title: "Plan the week", when: "1m", contextId: "folder", children: [] }] };
  const repo = { id: "pp-eco-code", name: "code", group: "eco", defaultBranch: "main", branches: ["main"], contexts: [{ id: "c1", kind: "checkout", branch: "main", path: "/w/eco/repos/code", head: "1234567890abcdef", status: "clean" }], sessions: [{ id: "r1", title: "Fix the bug", when: "2m", branch: "main", contextId: "c1", children: [] }] };
  store.state.projects.push(folder, repo);
  store.set({ projectMenu: { projectId: "group:eco" } });
  const menuText = () => root.querySelector("pi-project-menu .session-picker-body").textContent;
  assert.match(menuText(), /Plan the week/);
  assert.doesNotMatch(menuText(), /Fix the bug/, "repository sessions are not in the project's list");
  root.querySelector("pi-project-menu [data-act='open-repo'][data-id='pp-eco-code']").click();
  assert.equal(root.querySelector("pi-project-menu .session-picker-subtitle").textContent, "eco · code");
  const repoRows = [...root.querySelectorAll("pi-project-menu .history-entry-head")].map(row => row.textContent);
  assert.ok(repoRows.some(text => /Fix the bug/.test(text) && /main · 12345678 · 2m/.test(text)), "a repository session shows branch and short commit");
  assert.doesNotMatch(menuText(), /Plan the week/);
  root.querySelector("pi-project-menu [data-act='close-project-menu']").click();
  assert.ok(store.state.projectMenu, "Back from a repository returns to its project");
  assert.match(menuText(), /Plan the week/);

  // Conversations that are not open list apart, newest first, each with its age.
  folder.closed = [
    { id: "m1", title: "Moved talk", when: "2w" },
    { id: "e1", title: "Old talk", when: "1d" },
    { id: "e2", title: "Unread talk", when: "3d" },
  ];
  repo.closed = [{ id: "m2", title: "Moved repo work", when: "1w" }];
  store.set({ projectMenu: { projectId: "group:eco" } });
  const rows = title => [...root.querySelectorAll("pi-project-menu .history-entry-head")].filter(row => row.querySelector("strong").textContent === title);
  const rowOf = title => rows(title)[0];
  const rowHint = title => rowOf(title)?.querySelector("small").textContent;
  assert.equal(rowHint("Plan the week"), "1m");
  assert.match(menuText(), /Not open\s*3/);
  assert.doesNotMatch(menuText(), /Past sessions|Ended/);
  assert.equal(rowHint("Moved talk"), "2w");
  assert.equal(rowHint("Old talk"), "1d");
  assert.equal(rowHint("Unread talk"), "3d");
  assert.equal(rowOf("Moved talk").dataset.act, "toggle-preview");
  assert.equal(rowOf("Moved repo work"), undefined, "a repository's closed conversation lists under its repository");
  // Opening one asks the server first before it is selected.
  const previewed = extra => ({ projectId: "group:eco", preview: "closed:m1", previews: { "closed:m1": { records: [] } }, ...extra });
  const openButton = () => root.querySelector("pi-project-menu .convo-preview [data-act='open-closed'][data-id='m1']");
  const realFetch = globalThis.fetch;
  const selected = { view: store.state.view, projectId: store.state.projectId, sessionId: store.state.sessionId, chatId: store.state.chatId };
  const restores = [];
  let restoreAnswer = { ok: true, restored: true };
  globalThis.fetch = async (input, options) => {
    if (String(input) === "/api/state") throw new Error("not in this check");
    if (String(input) !== "/api/sessions/m1/restore") return realFetch(input, options);
    restores.push([options?.method, store.state.sessionId]);
    return new Response(JSON.stringify(restoreAnswer), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    store.set({ projectMenu: previewed() });
    openButton().click();
    for (let i = 0; i < 50 && store.state.sessionId !== "m1"; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(restores.length, 1);
    assert.equal(restores[0][0], "POST");
    assert.notEqual(restores[0][1], "m1", "opened on the server before it is selected");
    assert.deepEqual([store.state.projectId, store.state.sessionId, store.state.projectMenu], ["pp-eco", "m1", null]);
  } finally {
    store.set(selected);
    globalThis.fetch = realFetch;
  }
  // Titles are escaped, not markup.
  folder.closed = [{ id: "m3", title: "<img src=x onerror=alert(1)>", when: "1h" }];
  store.set({ projectMenu: { projectId: "group:eco" } });
  assert.equal(rowHint("<img src=x onerror=alert(1)>"), "1h");
  assert.equal(root.querySelector("pi-project-menu .history-entry :is(img, b, i, u)"), null, "nothing in a row became an element");
  store.set({ projectMenu: { projectId: "group:eco", repo: "pp-eco-code", preview: "closed:m2", previews: { "closed:m2": { records: [] } } } });
  assert.equal(rowHint("Moved repo work"), "1w");
  assert.equal(root.querySelector("pi-project-menu .convo-preview [data-act='open-closed'][data-id='m2']").dataset.pid, "pp-eco-code", "it opens in its repository");
  folder.sessions.length = 1;
  delete folder.closed; delete repo.closed;

  // Role runs fold into one collapsed row below the user's own sessions, and stay open across re-renders once opened.
  folder.sessions.push(
    { id: "rr1", title: "pi-web-developer: Fix the review findings", when: "1m", contextId: "folder", children: [] },
    { id: "rr2", title: "You are running as role pi-web/pi-web-developer for project eco", when: "2m", contextId: "folder", children: [] },
    { id: "mine", title: "primes-impl", when: "3m", contextId: "folder", children: [] },
  );
  store.set({ projectMenu: { projectId: "group:eco" } });
  const runGroup = () => root.querySelector("pi-project-menu details[data-role-runs]");
  assert.equal(runGroup().querySelector("summary").textContent, "Role runs 2");
  assert.equal(runGroup().open, false);
  assert.deepEqual([...runGroup().querySelectorAll(".history-entry-head strong")].map(node => node.textContent).sort(), ["You are running as role pi-web/pi-web-developer for project eco", "pi-web-developer: Fix the review findings"]);
  assert.ok(!runGroup().querySelector("[data-id='mine']"), "a renamed run is the user's");
  runGroup().open = true;
  runGroup().dispatchEvent(new dom.window.Event("toggle"));
  store.notify("state");
  assert.equal(runGroup().open, true);
  folder.sessions.length = 1;

  // Projects and Machines are two views of the same sessions, each complete.
  const prevSync = store.state.sync;
  const prevRemoteSessions = store.state.remoteSessions;
  store.set({
    projectMenu: null,
    remoteMachines: [
      {
        hostId: "m-tau",
        device: "tau",
        capabilities: { history: true, spawn: true, resume: true },
        projects: [{ name: "pi-web-ecosystem", path: "/home/pi/.pi/agent/pi-projects/pi-web-ecosystem" }],
        online: true,
      },
      {
        hostId: "m-ro",
        device: "readonly-box",
        capabilities: { history: true, spawn: false, resume: false },
        projects: [{ name: "homelab", path: "/Users/brain/.pi/agent/pi-projects/homelab" }],
        online: true,
      },
    ],
    remoteSessions: [
      { id: "rs-eco", sessionId: "rs-eco", device: "tau", project: "pi-web-ecosystem", cwdShort: "~/pi-web-ecosystem", title: "Eco task", online: true },
      { id: "rs-ad-hoc", sessionId: "rs-ad-hoc", device: "tau", project: "extra-proj", cwdShort: "~/extra-proj", title: "Extra work", online: true },
      { id: "rs-home", sessionId: "rs-home", device: "tau", project: null, cwdShort: "~", title: "Shell triage", online: true },
    ],
  });
  const work = () => root.querySelector("pi-sidebar .work-list");
  const labels = () => [...work().querySelectorAll(".row.project .lbl")].map(label => label.textContent);
  const machineLabels = () => [...work().querySelectorAll(".row.machine .lbl")].map(label => label.textContent);
  assert.equal(root.querySelector("pi-sidebar .projects-section").hidden, true, "local projects step aside when machines are active");
  const lens = name => root.querySelector(`pi-sidebar .room-rail [data-side='${name}']`).click();
  const ids = () => [...work().querySelectorAll("[data-act='remote-row']")].map(row => row.dataset.id).sort();
  const meta = id => work().querySelector(`[data-act='remote-row'][data-id='${id}'] .row-meta`)?.textContent || "";
  assert.deepEqual(labels(), ["extra-proj", "pi-web-ecosystem", "Standalone"], "only projects with open sessions, then those in none");
  assert.deepEqual(machineLabels(), []);
  assert.equal(meta("rs-eco"), "tau", "by project, quiet right-aligned text says where it runs");
  assert.equal(work().querySelector(".key-bar, .row-tag"), null, "sidebar rows carry no color bars or chips");
  const byProject = ids();
  lens("machines");
  assert.deepEqual(labels(), []);
  assert.deepEqual(machineLabels(), ["readonly-box", "tau"], "connected machines appear even when idle");
  assert.deepEqual(ids(), byProject, "both views list every session once");
  assert.equal(meta("rs-eco"), "pi-web-ecosystem", "by machine, quiet right-aligned text says what it is about");
  assert.equal(meta("rs-home"), "", "a session in no project has no right-side project label");
  work().querySelector("[data-act='remote-row'][data-id='rs-eco']").click();
  assert.equal(root.querySelector(".room-rail [data-side='machines']").getAttribute("aria-pressed"), "true", "opening a session keeps the view");
  lens("projects");
  assert.equal(work().querySelectorAll("button:not(.row-close)").length, 0, "rows carry no controls");
  const ecoRow = work().querySelector("[data-act='remote-row'][data-id='rs-eco']");
  assert.ok(ecoRow);
  assert.doesNotMatch(ecoRow.getAttribute("title") || "", /\/|~/, "remote row tooltip omits filepath");
  assert.equal(ecoRow.firstElementChild.className, "live-dot", "status dot sits first on the left");

  // A category's name opens it. Collapsed, only one category shows its sessions, and a tap on another shows that one first.
  const category = key => work().querySelector(`[data-key='${key}']`);
  const collapse = () => root.querySelector("pi-sidebar .side-collapse");
  category("work:pi-web-ecosystem").click();
  assert.equal(store.state.browsePanel.project, "pi-web-ecosystem");
  assert.ok(work().querySelector("[data-id='rs-eco']"), "its sessions stay listed");
  store.set({ browsePanel: null, view: "chat", remoteSessionId: "rs-eco", remoteSessionMeta: null, chatId: null, sessionId: null, projectId: null });
  collapse().click();
  assert.deepEqual(ids(), ["rs-eco"], "the current session's category stays open");
  assert.equal(category("work:extra-proj").getAttribute("aria-expanded"), "false");
  category("work:extra-proj").click();
  assert.deepEqual(ids(), ["rs-ad-hoc"]);
  assert.equal(store.state.browsePanel, null);
  category("work:extra-proj").click();
  assert.equal(store.state.browsePanel.project, "extra-proj", "the second tap opens it");
  store.set({ browsePanel: null, remoteSessionId: "rs-home" });
  assert.deepEqual(ids(), ["rs-home"], "opening a session moves the open category to its own");
  lens("machines");
  category("machine:tau").click();
  assert.equal(store.state.machinePanel.device, "tau");
  store.set({ machinePanel: null });
  lens("projects");
  collapse().click();
  assert.deepEqual(ids(), byProject);
  assert.equal(category("work:extra-proj").hasAttribute("aria-expanded"), false, "nothing to expand when everything shows");
  // Remote/archived headers and machine panel rows omit filepaths.
  store.set({ view: "chat", remoteSessionId: "rs-home", remoteSessionMeta: null, archivedSession: null, chatId: null, sessionId: null, projectId: null });
  assert.doesNotMatch(root.querySelector("pi-header .workspace-trigger").textContent, /~/, "remote chat header omits filepath");
  store.set({
    archivedSession: { device: "tau", sessionId: "arch-1", title: "Old triage", cwd: "/home/brain/scratch", cwdShort: "~/scratch", project: null },
    remoteSessionId: null,
  });
  assert.doesNotMatch(root.querySelector("pi-header .workspace-trigger").textContent, /scratch/, "archived chat header omits filepath");
  store.set({ archivedSession: null, machinePanel: { device: "tau", tab: "history" } });
  const activePanelText = [...root.querySelectorAll("pi-machine-panel .history-entry .history-main")].map(el => el.textContent).join(" | ");
  assert.match(activePanelText, /Eco task/);
  assert.match(activePanelText, /Shell triage/);
  assert.doesNotMatch(activePanelText, /~/, "machine panel active rows omit filepaths");
  store.set({ machinePanel: null });
  assert.doesNotMatch(work().textContent, /Past sessions/, "the sidebar lists only what is open");
  lens("machines");
  work().querySelector("[data-act='machine-history'][data-device='readonly-box']").click();
  assert.equal(store.state.machinePanel.device, "readonly-box");
  store.set({ machinePanel: null });

  // The room rail switches rooms and shows a live count badge on Needs you.
  const side = name => root.querySelector(`pi-sidebar .side-${name}`);
  store.set({ sideTab: "chats", sideRoom: "chats", remoteSessions: store.state.remoteSessions.map(r => r.id === "rs-eco" ? { ...r, waiting: true } : r) });
  assert.deepEqual([side("work").hidden, side("chats").hidden], [true, false]);
  const badge = root.querySelector(".room-rail .room-badge");
  assert.equal(badge.hidden, false, "Needs you room shows a count badge");
  lens("inbox");
  assert.equal(side("work").hidden, false);
  assert.match(work().querySelector(".row.waiting")?.textContent || "", /Eco task/);
  // Selecting an Inbox row shows it in the main pane without opening the chat; Mark read and Undo only change the list.
  const before = { view: store.state.view, chatId: store.state.chatId, sessionId: store.state.sessionId, projectId: store.state.projectId, remoteSessionId: store.state.remoteSessionId };
  work().querySelector("[data-act='inbox-item'][data-id='rs-eco']").click();
  assert.equal(store.state.view, "inbox");
  assert.equal(root.querySelector("[data-screen='inbox']").classList.contains("hidden"), false);
  assert.match(root.querySelector("pi-header .bar-title").textContent, /Eco task/);
  assert.equal(root.querySelector(".inbox-reply").hidden, true, "a waiting dialog is answered in its chat");
  root.querySelector("pi-header [data-act='conversation-menu']").click();
  root.querySelector("pi-header [data-act='inbox-read']").click();
  assert.equal(work().querySelector("[data-id='rs-eco']"), null, "marked read, it leaves the Inbox");
  assert.match(root.querySelector("pi-inbox").textContent, /Choose something|All caught up/);
  root.querySelector("[data-toasts] .app-toast:last-child [data-act='toast-action']").click();
  assert.ok(work().querySelector("[data-id='rs-eco']"), "Undo brings it back");
  // An unread session takes a reply inline.
  store.set({ unread: { ...store.state.unread, "rs-home": true } });
  work().querySelector("[data-act='inbox-item'][data-id='rs-home']").click();
  const replyForm = root.querySelector(".inbox-reply");
  assert.equal(replyForm.hidden, false);
  replyForm.querySelector("textarea").value = "Go with cedar";
  replyForm.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
  await new Promise(resolve => setTimeout(resolve, 10));
  const inlineReply = dom.window.__writeRequests.at(-1);
  assert.deepEqual([inlineReply.url, inlineReply.body.text, inlineReply.body.mode], ["/api/sessions/rs-home/message", "Go with cedar", "prompt"]);
  assert.equal(store.state.unread["rs-home"], undefined, "replying clears it from the Inbox");
  // A to do puts a quiet session in the Inbox.
  store.set({ todos: [{ id: "rs-home", kind: "remote", title: "Home", device: "x" }] });
  assert.match(work().querySelector("[data-id='rs-home']").textContent, /⚑/);
  store.set({ ...before, todos: [], inboxItem: null, toasts: [] });
  lens("projects");
  assert.equal(side("work").hidden, false);
  const waitingRow = work().querySelector(".row.waiting");
  assert.match(waitingRow.textContent, /Eco task/);
  assert.equal(waitingRow.querySelector(".live-dot"), waitingRow.firstElementChild, "status dot sits on the left before the session label");
  // Idle rows keep a blank aligned dot slot; streaming beats unread and carries a turn-start animation-delay.
  store.set({
    unread: { ...store.state.unread, "rs-home": true, "rs-ad-hoc": true },
    remoteSessions: store.state.remoteSessions.map(r => r.id === "rs-ad-hoc" ? { ...r, streaming: true, updatedAt: "2026-12-25T10:00:00.400Z" } : r),
  });
  const streamingRow = work().querySelector("[data-act='remote-row'][data-id='rs-ad-hoc']");
  assert.equal(streamingRow.classList.contains("streaming"), true, "streaming takes precedence over unread");
  assert.match(streamingRow.querySelector(".live-dot").getAttribute("style") || "", /animation-delay:-\d+ms/);
  const unreadRow = work().querySelector("[data-act='remote-row'][data-id='rs-home']");
  assert.equal(unreadRow.classList.contains("unread"), true);
  assert.equal(unreadRow.querySelector(".live-dot"), unreadRow.firstElementChild);
  store.set({
    unread: Object.fromEntries(Object.entries(store.state.unread).filter(([k]) => k !== "rs-home" && k !== "rs-ad-hoc")),
    remoteSessions: store.state.remoteSessions.map(r => r.id === "rs-ad-hoc" ? { ...r, streaming: false } : r),
  });
  const idleRow = work().querySelector("[data-act='remote-row'][data-id='rs-home']");
  assert.equal(idleRow.querySelector(".live-dot"), idleRow.firstElementChild);
  assert.equal(idleRow.querySelector(".live-dot").getAttribute("aria-hidden"), "true", "idle row keeps an invisible aligned dot slot");
  lens("projects");
  store.set({ query: "homelab" });
  assert.ok(work().querySelector("[data-act='open-idle-project'][data-project='homelab']"), "search surfaces idle projects");
  store.set({ query: "eco" });
  assert.deepEqual([side("work").hidden, side("chats").hidden], [false, false]);
  store.set({ query: "" });

  // Browse panel exposes closed sessions, all projects (including idle), and machines.
  root.querySelector("pi-sidebar [data-act='open-browse']").click();
  const browsePanel = root.querySelector("pi-browse-panel");
  assert.ok(browsePanel.querySelector(".browse-panel"), "Browse panel opens");
  browsePanel.querySelector("[data-browse-tab='projects']").click();
  assert.match(browsePanel.textContent, /homelab/, "idle project is reachable from Browse -> Projects");
  browsePanel.querySelector("[data-browse-tab='machines']").click();
  assert.match(browsePanel.textContent, /readonly-box/, "idle machine is reachable from Browse -> Machines");
  {
    const baseFetch = globalThis.fetch;
    const asked = [];
    globalThis.fetch = async (input, options) => {
      const url = String(input);
      if (!/^\/api\/machines\/[^/]+\/history\?/.test(url)) return baseFetch(input, options);
      const project = new URL(url, "http://x").searchParams.get("project");
      asked.push(project);
      return Response.json({ sessions: project && url.includes("/tau/") ? [{ sessionId: "old-eco", title: "Months ago", project }] : [] });
    };
    try {
      browsePanel.querySelector("[data-browse-tab='closed']").click();
      browsePanel.querySelector("[data-browse-tab='projects']").click();
      browsePanel.querySelector("[data-act='project-closed'][data-project='pi-web-ecosystem']").click();
      for (let i = 0; i < 50 && !/Months ago/.test(browsePanel.textContent); i++) await new Promise(resolve => setTimeout(resolve, 10));
      assert.match(browsePanel.textContent, /Months ago/, "a project's older sessions are asked for by project");
      assert.ok(asked.includes("pi-web-ecosystem"));
    } finally { globalThis.fetch = baseFetch; }
  }
  browsePanel.querySelector("[data-act='close']").click();
  assert.equal(store.state.browsePanel, null);

  // New: only what can run the project is offered, one start at a time, and the typed message follows once it is online.
  const machineFetch = globalThis.fetch;
  const spawnRequests = [], messages = [];
  let resolveSpawn;
  globalThis.fetch = async (input, options) => {
    if (String(input) === "/api/machines/tau/spawn") {
      spawnRequests.push(JSON.parse(options.body));
      await new Promise(resolve => { resolveSpawn = resolve; });
      return json({ ok: true, sessionId: "rs-spawned-1", cwd: "/home/pi/eco", project: "pi-web-ecosystem" }, true, 201);
    }
    if (String(input) === "/api/sessions/rs-spawned-1/message") { messages.push(JSON.parse(options.body).text); return json({ ok: true }); }
    return machineFetch(input, options);
  };
  try {
    root.querySelector(".rail [data-act='new-chat']").click();
    const panel = root.querySelector("pi-new-panel");
    assert.equal(dom.window.document.body.classList.contains("modal-open"), true);
    panel.querySelector("[name='task']").value = "Tidy up";
    assert.equal(panel.querySelector("[data-act='about'][data-project='homelab']"), null, "a machine that can't start sessions offers nothing");
    panel.querySelector("[data-act='about'][data-project='pi-web-ecosystem']").click();
    assert.equal(panel.querySelector("[name='task']").value, "Tidy up", "choosing keeps the text");
    assert.deepEqual([...panel.querySelectorAll("[data-act='target']")].map(t => [t.dataset.target, t.getAttribute("aria-pressed")]), [["machine:tau", "true"]]);
    const submit = () => panel.querySelector("form").dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
    submit();
    submit();
    assert.deepEqual(spawnRequests, [{ project: "pi-web-ecosystem" }]);
    resolveSpawn();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(store.state.newPanel, null);
    assert.equal(store.state.remoteSessionId, "rs-spawned-1");
    assert.equal(new URL(dom.window.location.href).searchParams.get("s"), "rs-spawned-1");
    assert.deepEqual(messages, [], "not before the session is online");
    store.set({ remoteSessions: [...store.state.remoteSessions, { id: "rs-spawned-1", device: "tau", project: "pi-web-ecosystem", title: "Tidy up" }] });
    await new Promise(resolve => setTimeout(resolve, 600));
    assert.deepEqual(messages, ["Tidy up"]);

    // New -> Project: None + Where: tau starts an ad-hoc session on any spawn-capable machine (no pseudo-project needed).
    spawnRequests.length = 0;
    root.querySelector(".rail [data-act='new-chat']").click();
    const noneBtn = panel.querySelector("[data-act='about'][data-project='']");
    assert.ok(noneBtn, "None project chip is offered");
    noneBtn.click();
    assert.deepEqual([...panel.querySelectorAll("[data-act='target']")].map(t => t.dataset.target), ["chat", "machine:tau"]);
    panel.querySelector("[data-act='target'][data-target='machine:tau']").click();
    submit();
    assert.deepEqual(spawnRequests, [{}], "No project spawn omits project field");
    resolveSpawn();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(store.state.newPanel, null);

    // The open session's menu holds what its row used to.
    root.querySelector("pi-header [data-act='conversation-menu']").click();
    assert.deepEqual([...root.querySelectorAll("pi-header [role='menuitem']")].map(item => item.textContent), ["Mark as to do", "More on tau", "Close session"]);
    root.querySelector("pi-header [data-act='close-conversation']").click();
    assert.equal(store.state.confirm.type, "closeRemote", "closing on another machine still asks");
    store.set({ confirm: null });
  } finally {
    globalThis.fetch = machineFetch;
  }

  // Sidebar rows name a session, never its directory, in a project or not.
  {
    const { remoteSessions } = store.state;
    store.set({ remoteSessions: [{ id: "rs-loose", device: "tau", title: "Scratch", cwd: "/home/brain/dev/thing", cwdShort: "~/dev/thing", project: null }] });
    const row = root.querySelector("pi-sidebar [data-act='remote-row'][data-id='rs-loose']");
    assert.match(row.textContent, /Scratch/);
    assert.doesNotMatch(row.textContent, /dev\/thing/);
    store.set({ remoteSessions });
  }

  // Sign-ins tab: shows agy's state on the machine and signs it in by passing the code to the flow.
  {
    const priorFetch = globalThis.fetch;
    const sent = [];
    let flow = { id: "f1", state: "waiting_input", notification: { type: "auth_url", url: "https://accounts.google.com/x", instructions: "Sign in." }, prompt: { id: "p1", type: "manual_code", message: "Paste the code" } };
    let signedIn = false;
    globalThis.fetch = async (input, options = {}) => {
      const url = String(input);
      if (url === "/api/machines/tau/sign-ins") return json({ antigravity: { installed: true, signedIn, account: signedIn ? "me@example.com" : null } });
      if (url === "/api/machines/tau/sign-ins/antigravity") return json({ flow }, true, 202);
      if (url.startsWith("/api/auth-flows/f1")) {
        sent.push([options.method || "GET", options.body ? JSON.parse(options.body) : null]);
        if (options.method === "POST") { signedIn = true; flow = { id: "f1", state: "complete" }; }
        return json({ flow });
      }
      return priorFetch(input, options);
    };
    const settle = () => new Promise(resolve => setTimeout(resolve, 20));
    try {
      store.set({ machinePanel: { device: "tau", tab: "sign-ins" } });
      await settle();
      const panel = root.querySelector("pi-machine-panel");
      assert.match(panel.textContent, /Not signed in/);
      panel.querySelector("[data-act='sign-in']").click();
      await settle();
      assert.equal(panel.querySelector(".auth-note a").getAttribute("href"), "https://accounts.google.com/x");
      panel.querySelector("[data-sign-in-form] [name='code']").value = "abc";
      store.notify("state");
      assert.equal(panel.querySelector("[data-sign-in-form] [name='code']").value, "abc", "a redraw keeps the typed code");
      panel.querySelector("[data-sign-in-form]").dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
      await new Promise(resolve => setTimeout(resolve, 1200));
      assert.deepEqual(sent.find(([method]) => method === "POST"), ["POST", { promptId: "p1", value: "abc" }]);
      assert.match(panel.textContent, /Signed in as me@example.com/);

      flow = { id: "f1", state: "waiting_input", prompt: { id: "p2", type: "manual_code", message: "Paste the code" } };
      panel.querySelector("[data-act='sign-in']").click();
      await settle();
      dom.window.document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await settle();
      assert.equal(store.state.machinePanel, null);
      assert.equal(sent.at(-1)[0], "DELETE", "closing the panel, by Esc too, cancels an unfinished sign-in");
    } finally {
      globalThis.fetch = priorFetch;
    }
  }

  // Machine spawn modal uses session-picker scrim, sets body.modal-open, toggles Directory only on custom dir, and preserves typed values on error.
  store.set({ machinePanel: { device: "tau", tab: "spawn" } });
  assert.ok(root.querySelector("pi-machine-panel .session-picker-scrim .session-picker.machine-modal"), "Machine modal uses session-picker frame");
  assert.equal(dom.window.document.body.classList.contains("modal-open"), true, "body.modal-open set for machinePanel");
  assert.ok(root.querySelector("pi-machine-panel [data-spawn-form]"), "Machine spawn form renders");
  assert.equal(root.querySelector("pi-machine-panel [data-spawn-form] [name='cwd']"), null, "Directory input hidden when a project is selected");
  const projSelect = root.querySelector("pi-machine-panel [data-spawn-form] [name='project']");
  projSelect.value = "";
  projSelect.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  const cwdInput = root.querySelector("pi-machine-panel [data-spawn-form] [name='cwd']");
  assert.ok(cwdInput, "Directory input appears for (Custom directory)");
  cwdInput.value = "~/scratch";
  cwdInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  const labelInput = root.querySelector("pi-machine-panel [data-spawn-form] [name='label']");
  labelInput.value = "My tab";
  labelInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  const failFetch = globalThis.fetch;
  globalThis.fetch = async (input, options) => {
    if (String(input) === "/api/machines/tau/spawn") {
      return {
        ok: false,
        status: 403,
        headers: new Headers({ "content-type": "application/json" }),
        json: async () => ({ error: "cwd_not_allowed", message: "Not allowed" }),
      };
    }
    return failFetch(input, options);
  };
  try {
    root.querySelector("pi-machine-panel [data-spawn-form]").dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.match(root.querySelector("pi-machine-panel .panel-error").textContent, /Not allowed/);
    assert.equal(root.querySelector("pi-machine-panel [data-spawn-form] [name='cwd']").value, "~/scratch", "cwd preserved after error render");
    assert.equal(root.querySelector("pi-machine-panel [data-spawn-form] [name='label']").value, "My tab", "label preserved after error render");
  } finally {
    globalThis.fetch = failFetch;
  }
  root.querySelector("pi-machine-panel .session-picker-scrim").click();
  assert.equal(store.state.machinePanel, null, "clicking scrim closes machine modal");

  store.set({ machinePanel: null, graduateChat: { id: "c1", title: "Brainstorm" } });
  assert.ok(root.querySelector("pi-machine-panel .session-picker-scrim [data-graduate-form]"), "Chat Continue-in-project form renders in scrim");
  assert.equal(dom.window.document.body.classList.contains("modal-open"), true, "body.modal-open set for graduateChat");
  store.set({ graduateChat: null, remoteMachines: [], remoteSessions: prevRemoteSessions || [], remoteSessionId: null, remoteSessionMeta: null, sync: prevSync });

  // Roles: started from New, described in their own panel, and their runs listed with their project.
  {
    const priorFetch = globalThis.fetch;
    const before = Object.fromEntries(["projects", "roles", "chats", "remoteMachines", "remoteSessions", "sync"].map(key => [key, store.state[key]]));
    const calls = [];
    const role = { id: "homelab/infra-proposer", project: "homelab", role: "infra/infra-proposer", grant: "infra-proposer", description: "Opens infra PRs.", providers: ["infra-github"], egress: [{ host: "example.com", port: 443, access: "read-only" }], workspace: null, state: "none", problem: null };
    globalThis.fetch = async (input, options = {}) => {
      const url = String(input);
      if (url.startsWith("/api/roles/models")) return json({ models: [{ id: "anthropic/x", label: "Claude X" }] });
      if (url.startsWith("/api/roles/")) {
        calls.push([url, options.body ? JSON.parse(options.body) : null]);
        return json({ run: { id: "r1", state: "error", message: "The worker did not start" }, models: [] }, true, 202);
      }
      if (url === "/api/remote-workspaces/homelab-infra-proposer?purge=1") { calls.push([url, options.method]); return json({ ok: true }); }
      return priorFetch(input, options);
    };
    const settle = () => new Promise(resolve => setTimeout(resolve, 20));
    try {
      store.set({ roles: [role] });
      const { openNew } = await import("../public/js/new-panel.js");
      openNew({ project: "homelab", target: "role:homelab/infra-proposer" });
      const start = root.querySelector("pi-new-panel");
      const submit = () => start.querySelector("form").dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
      await settle();
      assert.deepEqual(calls, [], "choosing a role starts nothing");
      submit();
      assert.match(start.querySelector(".panel-error").textContent, /what this role should do/);
      start.querySelector("[name='model']").value = "anthropic/x";
      start.querySelector("[name='task']").value = "Fix it";
      submit();
      await settle();
      assert.deepEqual(calls, [["/api/roles/runs", { project: "homelab", role: "infra/infra-proposer", task: "Fix it", model: "anthropic/x" }]]);
      assert.match(start.querySelector(".panel-error").textContent, /did not start/);
      assert.equal(start.querySelector("[name='task']").value, "Fix it", "a failed start keeps the task");
      start.querySelector("[data-act='role-details']").click();
      assert.equal(store.state.newPanel, null);
      const panel = root.querySelector("pi-role-panel");
      assert.match(panel.textContent, /Opens infra PRs/);
      assert.match(panel.textContent, /example\.com \(read only\)/);

      const project = { id: "pp-homelab-infra-proposer", name: "homelab-infra-proposer", workspace: "homelab-infra-proposer", workspaceState: "sleeping", branches: [], contexts: [], sessions: [{ id: "run-1", title: "infra-proposer: Fix it", name: "x", agentKind: "run", children: [] }], closed: [{ id: "run-0", title: "infra-proposer: Older fix", updatedAt: "2026-01-01T00:00:00Z", children: [] }] };
      store.set({ roles: [{ ...role, workspace: "homelab-infra-proposer", state: "sleeping" }], projects: [...before.projects, project], remoteMachines: [{ device: "tau", capabilities: { history: true, spawn: true }, projects: [{ name: "homelab" }] }] });
      store.notify("state");
      const run = root.querySelector("pi-sidebar .work-list [data-id='run-1'][data-pid='pp-homelab-infra-proposer']");
      assert.equal(run.querySelector(".lbl").textContent, "Fix it");
      store.setSideRoom("machines");
      const work = root.querySelector("pi-sidebar .work-list");
      const awake = { ...role, workspace: "homelab-infra-proposer", state: "running" };
      assert.equal(work.querySelector("[data-id='run-1']"), null, "Machines room lists machine sessions, not cluster runs");
      store.setSideRoom("workers");
      assert.match(work.textContent, /infra-proposer/, "Workers room lists available roles");
      store.set({ roles: [awake] });
      const worker = () => work.querySelector(".row.worker");
      assert.ok(worker(), "awake worker appears in Workers room");
      assert.equal(worker().dataset.id, "run-1", "it opens its latest run");
      assert.equal(worker().querySelector(".row-meta").textContent, "homelab");
      store.set({ projects: before.projects });
      worker().click();
      assert.equal(store.state.rolePanel, "homelab/infra-proposer", "with no runs it opens the worker's details");
      store.set({ rolePanel: null, projects: [...before.projects, project] });
      store.setSideRoom("projects");
      assert.equal(work.querySelectorAll(".row.conversation[data-id='run-1']").length, 1, "the run itself stays with its project");
      store.set({ newPanel: null, roles: [{ ...role, workspace: "homelab-infra-proposer", state: "sleeping" }] });
      assert.equal(work.querySelector("[data-id='run-0']"), null, "a closed run is off the sidebar");
      root.querySelector("pi-sidebar [data-act='open-browse']").click();
      const history = root.querySelector("pi-browse-panel");
      history.querySelector("[data-browse-source='roles']").click();
      assert.deepEqual([...history.querySelectorAll(".browse-row-title")].map(el => el.textContent), ["Older fix"]);
      assert.equal(history.querySelector("[data-act='restore-chat'][data-id='run-0']").dataset.pid, project.id);
      history.querySelector("[data-browse-tab='roles']").click();
      assert.match(history.querySelector(".browse-row-sub").textContent, /homelab · 2 runs/);
      history.querySelector("button[data-act='open-role']").click();
      assert.equal(store.state.browsePanel, null);
      assert.deepEqual([...panel.querySelectorAll("[data-act='open-run']")].map(el => [el.dataset.id, el.dataset.closed]), [["run-0", "1"], ["run-1", undefined]]);
      panel.querySelector("[data-act='open-run'][data-id='run-1']").click();
      assert.deepEqual([store.state.rolePanel, store.state.sessionId], [null, "run-1"]);
      root.querySelector("pi-sidebar .work-list [data-id='run-1']").click();
      assert.equal(root.querySelector("pi-header .bar-title span").textContent, "Fix it");
      assert.match(root.querySelector("pi-header .bar-sub").textContent, /infra-proposer.*homelab/, "the title bar names the role");
      store.set({ rolePanel: "homelab/infra-proposer" });
      panel.querySelector("[data-act='reset']").click();
      assert.equal(calls.length, 1, "reset asks first");
      panel.querySelector("[data-act='reset-confirmed']").click();
      await settle();
      assert.deepEqual(calls[1], ["/api/remote-workspaces/homelab-infra-proposer?purge=1", "DELETE"]);
    } finally {
      store.set({ rolePanel: null, newPanel: null, ...before });
      globalThis.fetch = priorFetch;
    }
  }
  assert.equal(root.querySelector("pi-sidebar .projects-section").hidden, false, "standalone Projects section returns when no machines/sync are active");

  // The Sessions filter: above 8 sessions; every word must match a row's title or branch.
  const { sessionMatches } = await import("../public/js/project-menu.js");
  assert.ok(sessionMatches(["Fix the Bug", "laptop"], "bug LAP"));
  assert.ok(!sessionMatches(["Fix the bug", "laptop"], "bug desktop"));
  assert.ok(sessionMatches(["Anything"], "  "));
  const extra = n => Array.from({ length: n }, (_, i) => ({ id: `x${i}`, title: `Extra ${i} ${i ? "desktop" : "phone"}`, when: "5m", contextId: "folder", children: [] }));
  const filterBox = () => root.querySelector("pi-project-menu .session-filter");
  const shownTitles = () => [...root.querySelectorAll("pi-project-menu .history-entry-head strong")].map(node => node.textContent);
  const sessionCount = () => [...root.querySelectorAll("pi-project-menu .session-history-heading")].find(node => /^Sessions/.test(node.textContent)).lastElementChild.textContent;
  const typeFilter = text => { filterBox().value = text; filterBox().dispatchEvent(new dom.window.Event("input", { bubbles: true })); };
  const baseSessions = folder.sessions.slice();
  folder.sessions = [...baseSessions, ...extra(7)];
  store.set({ projectMenu: { projectId: "group:eco" } });
  assert.equal(filterBox(), null, "no filter with 8 sessions");
  folder.sessions = [...baseSessions, ...extra(8)];
  store.set({ projectMenu: { projectId: "group:eco" } });
  assert.ok(filterBox(), "a filter with 9 sessions");
  assert.equal(dom.window.document.activeElement, filterBox(), "focused on open on a desktop");
  typeFilter("EXTRA 3");
  assert.deepEqual(shownTitles(), ["Extra 3 desktop"]);
  assert.equal(sessionCount(), "1 / 9");
  assert.equal(dom.window.document.activeElement, filterBox(), "typing keeps focus");
  typeFilter("extra desktop");
  assert.equal(shownTitles().length, 7, "several words must all match");
  store.notify("state");
  assert.equal(filterBox().value, "extra desktop", "a live update keeps the filter");
  typeFilter("phone 3");
  assert.deepEqual(shownTitles(), []);
  assert.match(menuText(), /No sessions match the filter\./);
  assert.equal(sessionCount(), "0 / 9");
  filterBox().dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  assert.ok(store.state.projectMenu, "Esc clears a filter first");
  assert.equal(filterBox().value, "");
  assert.equal(shownTitles().length, 9);
  typeFilter("plan");
  store.set({ projectMenu: { projectId: "group:eco" } });
  assert.equal(filterBox().value, "", "a new opening starts unfiltered");
  filterBox().dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  assert.equal(store.state.projectMenu, null, "Esc on an empty filter closes the menu");
  folder.sessions = baseSessions;

  store.set({ projectMenu: null, view: "chat", projectId: "pp-eco", sessionId: "f1", chatId: null });
  assert.equal(root.querySelector("pi-header .workspace-trigger").textContent.trim(), "eco", "a project session's header names only its project");
  assert.equal(root.querySelector("pi-header .sync-label"), null, "healthy exact synced stays hidden in the header");
  assert.match(root.querySelector("pi-header [data-act='session-panel']").getAttribute("aria-label"), /^Session menu for /);
  // A project-folder session's header opens its session panel too: session actions, no Git, and a way to the Project menu.
  root.querySelector("pi-header [data-act='session-panel']").click();
  assert.equal(store.state.projectMenu, null, "not the Project menu");
  assert.ok(root.querySelector("pi-session-picker [data-act='rename-session']"), "Rename is reachable");
  assert.equal(root.querySelector("pi-session-picker [data-act='close-session']").textContent, "Close");
  assert.doesNotMatch(root.querySelector("pi-session-picker").textContent, /End session|withdraws|archives/);
  assert.equal(root.querySelector("pi-session-picker [aria-label='Git']"), null, "no Git section without a repository");
  assert.equal(root.querySelector("pi-session-picker [data-act='open-fork']"), null, "no fork without a repository");
  root.querySelector("pi-session-picker [data-act='open-project-menu']").click();
  assert.equal(store.state.sessionPicker, null);
  assert.equal(store.state.projectMenu?.projectId, "group:eco", "Project… opens the project's menu");
  store.set({ projectMenu: null });
  store.set({ filesOpen: true });
  assert.equal(root.querySelector("pi-files .file-scope-label")?.textContent, "Repository:", "a project session's Files labels the repository it shows");
  assert.equal(root.querySelector("pi-files .file-repo")?.selectedOptions[0].textContent, "code");
  store.set({ filesOpen: false });
  store.set({ projectId: "pp-eco-code", sessionId: "r1" });
  assert.equal(root.querySelector("pi-header .workspace-trigger").textContent.trim(), "code · main");
  root.querySelector("pi-header [data-act='session-panel']").click();
  assert.ok(root.querySelector("pi-session-picker [aria-label='Git']"), "a repository session keeps its Git section");
  assert.ok(root.querySelector("pi-session-picker [data-act='open-project-menu']"), "and reaches its project's menu");
  store.set({ sessionPicker: null });
  store.state.projects.splice(-2, 2);
  store.set({ view: "chat", projectId: "p1", sessionId: "s1", chatId: null });

  // Each session has its own URL: switching adds a Back step, and Back and Forward move between sessions.
  const sessionInUrl = () => new URL(dom.window.location.href).searchParams.get("s");
  const traverse = delta => new Promise(resolve => {
    dom.window.addEventListener("popstate", () => setTimeout(resolve, 0), { once: true });
    dom.window.history.go(delta);
  });
  selectSession("p1", "s1", { history: "replace" });
  selectSession("p1", "sibling");
  assert.equal(sessionInUrl(), "sibling");
  selectSession("p1", "sibling"); // re-opening the open session adds no step
  await traverse(-1);
  assert.equal(store.state.sessionId, "s1", "Back opens the previous session");
  assert.equal(sessionInUrl(), "s1");
  await traverse(1);
  assert.equal(store.state.sessionId, "sibling", "Forward opens it again");
  const historyLength = dom.window.history.length;
  selectSession("p1", "s1", { history: "replace" });
  assert.equal(dom.window.history.length, historyLength, "a replace (startup, server move) adds no Back step");
  selectSession("p1", "sibling");
  assert.equal(dom.window.history.length, historyLength + 1, "a switch adds one");
  await new Promise(resolve => setTimeout(resolve, 20)); // let the switches' transcript loads land before the next checks
  store.set({ view: "chat", projectId: "p1", sessionId: "s1", chatId: null });

  // One copy row per turn, on its last reply; "Copy Turn" only when the turn had several.
  store.state.transcripts.s1 = { ...store.state.transcripts.s1, streaming: false };
  store.state.transcripts.s1.records = [
    { id: "u1", role: "user", text: "go" },
    { id: "r1", role: "assistant", text: "First note." },
    { id: "t1", role: "tool", name: "bash", args: {} },
    { id: "r2", role: "assistant", text: "Second note." },
    { id: "u2", role: "user", text: "again" },
    { id: "r3", role: "assistant", text: "Only reply." },
  ];
  store.set({ view: "chat", projectId: "p1", sessionId: "s1", chatId: null });
  const rec = id => root.querySelector(`[data-rec="${id}"]`);
  assert.equal(rec("r1").querySelector("[data-copy]"), null);
  assert.ok(rec("r1").classList.contains("reply-mid"));
  assert.ok(rec("r2").querySelector("[data-copy]:not([data-copy-turn])"));
  assert.equal(rec("r2").querySelector("[data-copy]:not([data-copy-turn])").dataset.tip, "Copy Response");
  assert.equal(rec("r2").querySelector("[data-copy-turn]")?.dataset.tip, "Copy Turn");
  assert.equal(rec("u1").querySelector("[data-copy]").dataset.tip, "Copy Message");
  assert.equal(rec("r3").querySelector("[data-copy-turn]"), null);
  let copied = null;
  Object.defineProperty(globalThis.navigator, "clipboard", { configurable: true, value: { writeText: async text => { copied = text; } } });
  rec("r2").querySelector("[data-copy-turn]").click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(copied, "First note.\n\nSecond note.");
  rec("r2").querySelector("[data-copy]:not([data-copy-turn])").click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(copied, "Second note.");
  delete globalThis.navigator.clipboard;

  store.set({ view: "chat", projectId: "p1", sessionId: "s1", chatId: null });
  store.state.transcripts.s1.records = [{
    id: "activity:agent:solo", role: "activity", kind: "agent", key: "agent:solo", status: "running",
    title: "Solo", activity: "Working without todos", items: [], source: "test",
  }];
  store.notify("transcript");
  assert.ok(root.querySelector(".activity-stack .agent-panel .activity-body"), "parallel work starts open while running");
  assert.match(root.querySelector(".activity-stack .agent-panel")?.textContent || "", /1 running/);
  assert.match(root.querySelector(".activity-stack .agent-panel")?.textContent || "", /Working without todos/);
  root.querySelector(".activity-stack .agent-panel [data-activity-toggle]").click();
  assert.equal(root.querySelector(".activity-stack .agent-panel .activity-body"), null, "parallel work can be collapsed");
  store.state.openActivity = {};
  store.state.transcripts.s1.records = [];
  store.notify("transcript");
  applyEvent({ v: 1, seq: 104, sessionId: "s1", type: "activity", record: {
    id: "activity:todo:1", role: "activity", kind: "todo", key: "todo", status: "in_progress",
    title: "Todos", summary: "1/2 complete", source: "test",
    items: [
      { id: "1", subject: "done", status: "completed", activeForm: "", blockedBy: [] },
      { id: "2", subject: "<safe>", status: "in_progress", activeForm: "checking", blockedBy: [] },
    ],
  } });
  assert.match(root.querySelector(".todo-panel")?.textContent || "", /1\/2/);
  assert.equal(root.querySelector(".todo-panel .activity-body"), null);
  assert.equal(root.querySelector(".todo-panel safe"), null);
  root.querySelector(".todo-panel [data-activity-toggle]").click();
  assert.ok(root.querySelector(".todo-panel .activity-body"));
  assert.match(root.querySelector(".todo-panel")?.textContent || "", /checking/);
  applyEvent({ v: 1, seq: 105, sessionId: "s1", type: "turn_end", reason: "done" });
  assert.equal(root.querySelector(".todo-panel .activity-body"), null);
  applyEvent({ v: 1, seq: 106, sessionId: "s1", type: "activity", record: {
    id: "activity:agent:a1", role: "activity", kind: "agent", key: "agent:a1", status: "running",
    title: "Explore", activity: "Checking files…", items: [], source: "test",
  } });
  assert.ok(root.querySelector(".activity-stack .agent-panel .activity-body"));
  assert.match(root.querySelector(".activity-stack .agent-panel")?.textContent || "", /Checking files/);
  const agentRow = root.querySelector(".subagent-row");
  const dialogProto = dom.window.HTMLDialogElement.prototype;
  dialogProto.showModal ??= function () { this.open = true; };
  dialogProto.close ??= function () { this.open = false; this.dispatchEvent(new dom.window.Event("close")); };
  agentRow.click();
  let detail = dom.window.document.querySelector(".agent-detail[open]");
  assert.equal(detail.querySelector("h2").textContent, "Explore");
  assert.match(detail.textContent, /Checking files/);
  assert.equal(root.querySelector(".activity-inline .bh-name"), null);
  applyEvent({ v: 1, seq: 107, sessionId: "s1", type: "activity", record: {
    id: "activity:agent:a1", role: "activity", kind: "agent", key: "agent:a1", runId: "a1",
    groupId: "group-1", parentMessageId: "assistant-1", revision: 2, status: "completed",
    title: "Explore", activity: "", summary: "Found the files.", toolCount: 2,
    createdAt: "2026-08-22T00:00:00.000Z", startedAt: "2026-08-22T00:00:00.000Z",
    endedAt: "2026-08-22T00:00:01.000Z", items: [], source: "test",
  } });
  assert.equal(root.querySelector(".subagent-panel"), null, "completed agents leave the live activity surface");
  assert.match(root.querySelector(".activity-inline .bh-name")?.textContent || "", /Explore/);
  assert.doesNotMatch(root.querySelector(".activity-inline")?.textContent || "", /Found the files/);
  assert.match(detail.textContent, /Found the files/, "the open dialog updates when work completes");
  assert.match(detail.textContent, /Completed/);
  detail.close();
  const historyAgent = root.querySelector(".activity-inline [data-subagent-id]");
  assert.equal(dom.window.document.activeElement, historyAgent, "closing restores focus to the agent's new location");
  historyAgent.click();
  detail = dom.window.document.querySelector(".agent-detail[open]");
  assert.match(detail.textContent, /Found the files/);
  applyEvent({ v: 1, seq: 107.1, sessionId: "s1", type: "activity", record: {
    ...store.state.transcripts.s1.records.find(record => record.runId === "a1"), status: "running", revision: 3, activity: "Late progress", summary: "",
  } });
  assert.equal(root.querySelector(".subagent-panel"), null);
  applyEvent({ v: 1, seq: 107.2, sessionId: "s1", type: "activity", record: {
    id: "activity:agent:a1", role: "activity", kind: "agent", key: "agent:a1", runId: "a1", status: "running", revision: 3, resuming: true,
    title: "Explore", activity: "resuming", summary: "", startedAt: new Date().toISOString(),
  } });
  assert.match(root.querySelector(".subagent-row")?.textContent || "", /Resuming/);
  assert.match(detail.textContent, /Resuming/);
  assert.doesNotMatch(detail.textContent, /Found the files/);
  assert.equal(store.state.transcripts.s1.records.find(record => record.runId === "a1").endedAt, undefined);
  detail.close();

  store.state.transcripts.s1.records.unshift({ id: "pending-1", pendingId: "client-1", role: "user", text: "optimistic", pending: true });
  store.notify("transcript");
  applyEvent({ v: 1, seq: 108, sessionId: "s1", type: "user_record", clientMessageId: "client-1", record: { id: "u-1", role: "user", text: "optimistic" } });
  assert.equal(root.querySelector(".delivery-status"), null);
  assert.ok(root.querySelector(".user-message-content"));
  assert.equal(store.state.transcripts.s1.records.some(record => record.pending), false);
  store.state.transcripts.s1.records.push({ id: "pending-2", pendingId: "client-2", role: "user", text: "refused elsewhere", pending: true });
  applyEvent({ v: 1, seq: 108.5, sessionId: "s1", type: "prompt_handled", clientMessageId: "client-2" });
  assert.equal(store.state.transcripts.s1.records.some(record => record.pendingId === "client-2"), false, "a handled prompt leaves no bubble");
  store.state.transcripts.s1.records.push({ id: "failed-1", role: "user", text: "failed", deliveryError: "provider unavailable" });
  store.notify("transcript");
  assert.equal(root.querySelector(".delivery-status")?.textContent, "ERROR: Unable to send.");
  applyEvent({ v: 1, seq: 109, sessionId: "s1", type: "activity", record: {
    id: "activity:compaction", role: "activity", kind: "status", key: "compaction", status: "running",
    title: "Compacting", summary: "context…", items: [], source: "pi",
  } });
  assert.equal(root.querySelector(".activity-status strong")?.textContent, "Compacting");
  assert.equal(root.querySelector(".activity-status span:last-child")?.textContent, "context…");
  assert.ok(root.querySelector(".activity-inline .activity-status"));
  assert.equal(root.querySelector(".activity-stack .activity-status"), null);
  assert.equal(store.state.transcripts.s1.compacting, true);
  assert.equal(root.querySelector(".send-btn").disabled, true);
  assert.match(root.querySelector("textarea").placeholder, /Compacting context/);

  store.state.projects[0].sessions[0].branch = "feat/ship";
  store.state.transcripts.s1.compacting = false;
  store.notify("state");
  applyEvent({ v: 1, seq: 110, sessionId: "s1", type: "turn_start", turnId: "t-error" });
  applyEvent({ v: 1, seq: 111, sessionId: "s1", type: "message_start", messageId: "a-error", role: "assistant" });
  applyEvent({ v: 1, seq: 112, sessionId: "s1", type: "turn_end", turnId: "t-error", reason: "errored", error: "Insufficient quota." });
  assert.equal(store.transcript("s1").streaming, false);
  assert.equal(root.querySelector(".turn-error")?.textContent, "ERROR: Insufficient quota.");
  assert.equal(root.querySelector(".pi-think"), null);

  const scroller = root.querySelector(".scrollable");
  Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 1200 });
  Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 400 });
  store.state.transcripts.s1 = {
    records: [{ id: "latest", role: "assistant", text: "latest" }],
    streaming: false, seq: 1, scrollToLatest: true,
  };
  store.notify("transcript");
  assert.equal(scroller.scrollTop, 1200);

  const longRecords = Array.from({ length: 1020 }, (_, index) => ({
    id: `long-${index}`, role: "assistant", text: `message ${index}`,
  }));
  store.state.transcripts.s1 = { records: longRecords, streaming: false, seq: 320 };
  store.notify("transcript");
  const thread = root.querySelector("pi-thread");
  const initialRendered = thread.querySelectorAll(".assist").length;
  assert.ok(initialRendered < longRecords.length);
  assert.match(thread.textContent, /message 1019/);
  assert.doesNotMatch(thread.textContent, /message 0/);
  assert.equal(thread.querySelector("[data-load-earlier]"), null);
  scroller.scrollTop = 0;
  scroller.dispatchEvent(new dom.window.Event("scroll"));
  assert.ok(thread.querySelectorAll(".assist").length > initialRendered);

  // Unchanged state must not rebuild the transcript: rebuilding drops taps
  // and costs a full layout on every background refresh.
  const firstNode = thread.querySelector("[data-rec]");
  assert.ok(firstNode);
  store.notify("state");
  store.notify("transcript");
  assert.equal(thread.querySelector("[data-rec]"), firstNode);
  // A real change still re-renders.
  longRecords.at(-1).text = "message changed";
  store.state.transcripts.s1 = { ...store.state.transcripts.s1, records: [...longRecords] };
  store.notify("transcript");
  assert.match(thread.textContent, /message changed/);


  scroller.scrollTop = 240;
  store.state.transcripts.s1 = { records: [...longRecords], streaming: false, seq: 321, scrollToLatest: false };
  store.notify("transcript");
  assert.equal(scroller.scrollTop, 240, "background transcript reload keeps the user's scroll position");

  root.querySelector("pi-header [data-act='session-panel']")?.click();
  assert.ok(root.querySelector(".session-picker"));
  assert.equal(root.querySelector("[data-act='apply-session-branch'][data-mode='switch']"), null);
  root.querySelector("[data-act='close-session-picker']")?.click();

  dom.window.__holdMerge = true;
  store.set({ view: "chat", projectId: "p1", sessionId: "s1", chatId: null, sessionPicker: null, confirm: null });
  root.querySelector("pi-header [data-act='session-panel']").click();
  root.querySelector("[data-act='merge-branch']").click();
  root.querySelector(".confirm-modal [data-act='go']").click();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(root.querySelector(".confirm-progress .operation-dot"));
  const mergeOperation = store.state.operations.find(operation => operation.kind === "merge" && operation.sessionId === "s1");
  applyEvent({ type: "operation_log", operationId: mergeOperation.id, event: { at: Date.now(), type: "phase", message: "Running git merge." } });
  assert.match(root.querySelector(".confirm-progress").textContent, /Running git merge/);
  assert.equal(root.querySelector(".confirm-progress").parentElement.classList.contains("confirm-actions"), true);
  assert.equal(root.querySelector(".confirm-progress").previousElementSibling.classList.contains("confirm-button-row"), true);
  dom.window.__mergeFails = true;
  root.querySelector(".confirm-modal [data-act='cancel']").click();
  assert.equal(root.querySelector(".confirm-modal"), null);
  dom.window.__resolveMerge();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(root.querySelector(".confirm-modal"), null, "a dismissed merge does not resurrect its error modal");
  assert.match(store.state.error, /http_502/);
  dom.window.__holdMerge = false;
  dom.window.__mergeFails = false;

  const closeButton = root.querySelector("[data-id='sibling'] .row-close");
  assert.deepEqual([closeButton.title, closeButton.getAttribute("aria-label").startsWith("Close ")], ["Close", true], "a conversation is closed, not ended");
  assert.ok(closeButton);
  // A conversation with queued messages is not closed: the server refuses, and the reason is said.
  const closingFetch = globalThis.fetch;
  globalThis.fetch = async (input, options) => String(input).endsWith("/api/sessions/sibling/close")
    ? new Response(JSON.stringify({ error: "session_queued" }), { status: 409, headers: { "content-type": "application/json" } })
    : closingFetch(input, options);
  try {
    closeButton.click();
    await new Promise(resolve => setTimeout(resolve, 20));
  } finally { globalThis.fetch = closingFetch; }
  assert.match(store.state.error, /queued messages\. Send or clear them before closing/);
  assert.ok(root.querySelector("[data-id='sibling'] .row-close"), "it stays on the sidebar");
  store.set({ error: null });
  // A detached copy the server could not attach as it loaded says so when it is selected, not only when a send fails.
  const shownKey = store.activeKey();
  const shownModel = store.state.model;
  globalThis.fetch = async (input, options) => String(input) === `/api/sessions/${shownKey}/context`
    ? new Response(JSON.stringify({ error: "sync_detached", message: "This conversation is not syncing: pi-sync did not attach it. Try again." }), { status: 409, headers: { "content-type": "application/json" } })
    : closingFetch(input, options);
  try {
    store.set({ model: `${shownModel || "model"}-other` });
    await new Promise(resolve => setTimeout(resolve, 20));
  } finally { globalThis.fetch = closingFetch; }
  assert.ok(shownKey, "a conversation is open");
  assert.match(store.state.error || "", /not syncing: pi-sync did not attach it/);
  store.set({ error: null, model: shownModel });
  root.querySelector("[data-id='sibling'] .row-close").click();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(store.state.confirm, null, "Closing a session does not open a warning modal");
  assert.equal(root.querySelector(".confirm-modal"), null);
  assert.equal(root.querySelector(".operation-modal"), null, "closing a session does not open a terminal modal");
  store.set({ settingsCategory: "pi" });
  root.querySelector("pi-settings [data-act='open-logs']").click();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.match(root.querySelector(".logs-modal").textContent, /Session closed/);
  assert.doesNotMatch(root.querySelector(".logs-modal").textContent, /pi close/);
  root.querySelector("[data-act='close-logs']").click();

  Object.defineProperty(dom.window.document, "visibilityState", { configurable: true, value: "visible" });
  store.transcript("s1").streaming = false;
  store.transcript("s1").compacting = false;
  store.clearDraft("s1");
  composer.attachments = [];
  composer.renderAttachments();
  textarea.value = "";
  store.set({ view: "chat", projectId: "p1", sessionId: "s1", chatId: null, sessionPicker: null, error: null });
  await new Promise(resolve => setTimeout(resolve, 20));
  applyEvent({ v: 1, seq: 102, sessionId: "sibling", type: "session_switched", toSessionId: "sync-target" });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(store.state.sessionId, "s1", "switches from another conversation do not move this tab");

  textarea.value = "same-id draft";
  textarea.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  applyEvent({ v: 1, seq: 103, sessionId: "s1", type: "session_switched", toSessionId: "s1" });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(store.state.sessionId, "s1");
  assert.equal(textarea.value, "same-id draft", "a same-ID catch-up keeps the draft");
  assert.doesNotMatch(root.querySelector(".command-notice")?.textContent || "", /replacement is ready/);
  textarea.value = "";
  textarea.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(store.state.sessionId, "s1", "same-ID catch-up reloads without reselection");
  assert.equal(store.state.commandNotice, null);

  dom.window.__addSyncTargetOnStateRefresh = true;
  textarea.value = "source draft";
  textarea.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  applyEvent({ v: 1, seq: 104, sessionId: "s1", type: "session_switched", toSessionId: "sync-target" });
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(store.state.sessionId, "sync-target", "a replacement opens without waiting for the source draft");
  assert.equal(store.draft("s1"), "source draft", "the source draft stays with its conversation");
  store.clearDraft("s1");

  selectSession("p1", "s1");
  await new Promise(resolve => setTimeout(resolve, 20));
  dom.window.__holdState = true;
  applyEvent({ v: 1, seq: 105, sessionId: "s1", type: "session_switched", toSessionId: "sync-target" });
  for (let i = 0; i < 10 && !dom.window.__resolveState; i++) await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(typeof dom.window.__resolveState, "function", "switch waits for state discovery");
  selectSession("p1", "sibling");
  dom.window.__holdState = false;
  dom.window.__resolveState();
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(store.state.sessionId, "sibling", "selection changes during state refresh prevent stale SSE navigation");

  selectSession("p1", "s1");
  textarea.value = "first submission";
  textarea.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  dom.window.__holdMessage = true;
  const sending = composer.send();
  store.setDraft("newer unsent text", "s1");
  store.setDraftAttachments([{ type: "image", data: "Zm9v", mimeType: "image/png", name: "later.png" }], "s1");
  dom.window.__releaseMessage();
  await sending;
  assert.equal(store.draft("s1"), "newer unsent text", "a completed send cannot clear newer text");
  assert.equal(store.draftAttachments("s1").length, 1, "a completed send cannot clear newer attachments");
  assert.equal(textarea.value, "newer unsent text");

  dom.window.__failWrites = true;
  const failing = composer.send();
  store.setDraft("latest unsent text", "s1");
  store.setDraftAttachments([{ type: "image", data: "YmFy", mimeType: "image/png", name: "latest.png" }], "s1");
  dom.window.__releaseMessage();
  await failing;
  assert.equal(store.draft("s1"), "latest unsent text", "a failed send cannot restore over newer text");
  assert.equal(store.draftAttachments("s1")[0].name, "latest.png", "a failed send cannot restore over newer attachments");
  dom.window.__holdMessage = false;
  dom.window.__failWrites = false;
  store.clearDraft("s1");
  state.chats.push({ id: "fallback-chat", title: "Standalone chat", streaming: false });

  selectSession("p1", "s1");
  await new Promise(resolve => setTimeout(resolve, 30));
  Object.assign(state.chats[0], {
    model: "mock/smart",
    requestedModel: "anthropic/claude-opus-5-5",
    modelFallback: true,
    modelUnavailable: false,
  });
  dom.window.__addSyncTargetOnStateRefresh = false;
  state.projects[0].sessions = [];
  await refreshState();
  assert.equal(store.state.sessionId, "s1");
  assert.equal(state.chats[0].id, "fallback-chat");
  applyEvent({ v: 1, seq: 200, sessionId: "s1", type: "session_closed" });
  assert.equal(store.transcript("s1").seq, 200);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(store.state.chatId, "fallback-chat", "closing the last project session falls back to a chat");
  assert.deepEqual({
    model: store.state.model,
    requestedModel: store.state.requestedModel,
    modelFallback: store.state.modelFallback,
    modelUnavailable: store.state.modelUnavailable,
  }, {
    model: "mock/smart",
    requestedModel: "anthropic/claude-opus-5-5",
    modelFallback: true,
    modelUnavailable: false,
  }, "fallback navigation replaces all active model metadata");


  // Chat activity: custom-element registration is per process, so this runs inside the gate's window.
  {
    store.set({ view: "chat", projectId: "p1", sessionId: "s1", chatId: null });
    const T = 1_000_000;
    store.state.transcripts.s1 = { streaming: false, seq: 0, records: [
      { id: "u1", role: "user", text: "fix files.js", at: T },
      { id: "a:u1", role: "assistant", text: "Done.", thinking: "Read the file first.", toolIds: ["t1"], at: T + 1000 },
      { id: "t1", role: "tool", tool: "read", arg: "src/files.js", meta: "2ms", out: "contents", at: T + 1000 },
      { id: "sum1", role: "summary", text: "Read files.js", toolCallIds: ["t1"], at: T + 42000 },
    ] };
    store.notify("transcript");
    const thread = root.querySelector("pi-thread");

    assert.match(thread.textContent, /Done\./);
    assert.doesNotMatch(thread.textContent, /Read the file first/, "thinking is never shown inline");
    assert.equal(thread.querySelector(".block"), null, "tool calls are not inline");
    assert.equal(thread.querySelector(".busy-row"), null, "an idle chat has no busy line");
    assert.equal(thread.querySelector(".turn-done-row").textContent.trim(), "Worked 42s · 1 step›");

    store.state.transcripts.s1.streaming = true;
    store.state.transcripts.s1.records.push({ id: "t2", role: "tool", tool: "bash", arg: "npm test", meta: "", out: "", at: T + 43000, running: true });
    store.notify("transcript");
    assert.equal(thread.querySelector(".busy-text").textContent, "Working…");
    assert.equal(thread.querySelectorAll(".busy-dots i").length, 6, "the spinner is a 2×3 dot grid");
    const litDots = new Set();
    for (let sample = 0; sample < 14; sample++) {
      thread.querySelectorAll(".busy-dots i").forEach((dot, index) => { if (dot.classList.contains("on")) litDots.add(index); });
      await new Promise(resolve => setTimeout(resolve, 80));
    }
    assert.equal(litDots.size, 6, "every spinner dot lights in some frame");
    assert.equal(thread.querySelector(".turn-done-row"), null, "a running turn has no finished row");

    applyEvent({ v: 1, seq: 0.4, sessionId: "s1", type: "queue_update", steering: ["use the other file"], followUp: ["then run lint"] });
    assert.deepEqual([...thread.querySelectorAll(".queued-msg .bubble")].map(el => el.textContent), ["use the other file", "then run lint"], "queued texts show while the turn runs");
    assert.match(thread.querySelector("[data-act='clear-queue']").textContent, /2 queued · Clear queue/);
    const realFetch = globalThis.fetch;
    let cleared = null;
    globalThis.fetch = async url => { cleared = String(url); return { ok: true, status: 200, json: async () => ({ steering: [], followUp: [] }) }; };
    thread.querySelector("[data-act='clear-queue']").click();
    await new Promise(resolve => setTimeout(resolve, 0));
    globalThis.fetch = realFetch;
    assert.equal(cleared, "/api/sessions/s1/queue/clear");
    applyEvent({ v: 1, seq: 0.6, sessionId: "s1", type: "queue_update", steering: [], followUp: [] });
    assert.equal(thread.querySelector(".queued-msg"), null, "an empty queue shows nothing");
    applyEvent({ v: 1, seq: 1, sessionId: "s1", type: "extension_ui_working", message: "Summarizing the test run" });
    assert.equal(thread.querySelector(".busy-text").textContent, "Summarizing the test run", "the extension's live line wins");

    applyEvent({ v: 1, seq: 2, sessionId: "s1", type: "turn_end", reason: "done" }, true);
    assert.equal(thread.querySelector(".busy-row"), null);
    assert.equal(thread.querySelector(".turn-done-row").textContent.trim(), "Worked 43s · 2 steps›");
    store.state.transcripts.s1.records.push({ id: "sum2", role: "summary", text: "Read files.js", continues: true, toolCallIds: ["t2"], at: T + 43000 });
    store.notify("transcript");

    thread.querySelector(".turn-done-row").click();
    assert.equal(location.hash, "#steps=u1");
    assert.ok(thread.querySelector(".steps-view"), "steps replace the chat in place");
    assert.equal(thread.querySelector(".turn-done-row"), null);
    assert.match(thread.querySelector(".step-summary").textContent, /Read files\.js/);
    assert.equal(thread.querySelector(".step-group-body"), null, "summaries start collapsed");
    thread.querySelector(".step-summary").click();
    assert.match(thread.querySelector(".step-group-body").textContent, /src\/files\.js/);
    assert.equal(thread.querySelectorAll(".step-summary").length, 1, "a merged step joins its breadcrumb instead of adding a line");
    assert.match(thread.querySelector(".step-group-body").textContent, /npm test/, "the merged step's tools are grouped under it");
    thread.querySelector('[data-toggle="think:a:u1"]').click();
    assert.match(thread.querySelector(".step-thinking").textContent, /Read the file first\./);

    thread.querySelector("[data-steps-back]").click();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(thread.querySelector(".steps-view"), null);
    assert.ok(thread.querySelector(".turn-done-row"), "the chat returns with its turn row");
    assert.equal(location.hash, "");

    const T2 = T + 120_000;
    store.state.transcripts.s1.records.push(
      { id: "u2", role: "user", text: "Check screenshots", at: T2 },
      { id: "tb1", role: "tool", tool: "bash", arg: "npm test", meta: "1.2s", out: "ok", at: T2 + 1000 },
      { id: "sum-b1", role: "summary", text: "Ran test suite", toolCallIds: ["tb1"], at: T2 + 1500 },
      { id: "poll1", role: "tool", tool: "bridge_poll_result", arg: "Poll bash (x4)", meta: "64ms", out: "4 polls · 2026-01-01T00:00:01Z → 2026-01-01T00:00:02Z", at: T2 + 2000 },
      { id: "rf1", role: "tool", tool: "read_file", arg: "/Users/brain/.pi/agent/steps/362/media_0.png", meta: "", out: "Showing binary file of type image/png", at: T2 + 2500 },
      { id: "tb2", role: "tool", tool: "edit", arg: "public/js/thread.js", meta: "", out: "edited", at: T2 + 3000 },
      { id: "sum-b2", role: "summary", text: "Updated thread view", toolCallIds: ["tb2"], at: T2 + 3500 },
      { id: "a:u2", role: "assistant", text: "Done.", at: T2 + 4000 },
    );
    store.state.transcripts.s1 = { ...store.state.transcripts.s1 }; // opened, not streamed
    store.notify("transcript");
    thread.querySelector('[data-steps-open="u2"]').click();
    const stepChildren = [...thread.querySelector(".steps-body").children];
    assert.deepEqual(stepChildren.map(el => el.className), ["step-group", "step-list", "step-group"], "unclaimed bridge tools interleave chronologically between summary groups");
    assert.equal(thread.querySelector(".steps-subhead"), null, "unclaimed steps are no longer separated under an Other steps heading");
    const pollHead = stepChildren[1].querySelector('[data-toggle="poll1"]');
    assert.equal(pollHead.querySelector(".bh-name").textContent, "bridge_poll_result");
    assert.equal(pollHead.querySelector(".bh-arg").textContent, "Poll bash (x4)");
    assert.equal(pollHead.querySelector(".bh-arg").classList.contains("rtl"), false);
    pollHead.click();
    assert.match(thread.querySelector(".steps-body .step-list pre").textContent, /4 polls/);
    const readHead = thread.querySelector('[data-toggle="rf1"]');
    assert.equal(readHead.querySelector(".bh-arg").classList.contains("rtl"), true, "file path tool args keep their filename tail visible");
    assert.equal(readHead.querySelector(".bh-arg").getAttribute("title"), "/Users/brain/.pi/agent/steps/362/media_0.png");
    assert.equal(readHead.querySelector(".bh-arg bdi")?.textContent, "/Users/brain/.pi/agent/steps/362/media_0.png");
    thread.querySelector("[data-steps-back]").click();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(thread.querySelector(".steps-view"), null);

    // Finished subagents inside a turn move into that turn's Steps view rather than stacking inline in chat.
    const T3 = T2 + 60_000;
    const dialogProto = dom.window.HTMLDialogElement.prototype;
    dialogProto.showModal ??= function () { this.open = true; };
    dialogProto.close ??= function () { this.open = false; this.dispatchEvent(new dom.window.Event("close")); };
    store.state.transcripts.s1.records.push(
      { id: "u3", role: "user", text: "Fan out wave checks", at: T3 },
      {
        id: "activity:agent:w1", role: "activity", kind: "agent", key: "agent:w1", runId: "w1",
        status: "completed", revision: 2, title: "Wave 4 storage", summary: "All 12 storage tests passed.",
        startedAt: new Date(T3 + 1000).toISOString(), endedAt: new Date(T3 + 12000).toISOString(), at: T3 + 12000,
      },
      {
        id: "activity:agent:w2", role: "activity", kind: "agent", key: "agent:w2", runId: "w2",
        status: "completed", revision: 2, title: "Wave 5 invariants", summary: "Verified 15 invariants.",
        startedAt: new Date(T3 + 2000).toISOString(), endedAt: new Date(T3 + 15000).toISOString(), at: T3 + 15000,
      },
      { id: "a:u3", role: "assistant", text: "Both waves checked.", at: T3 + 16000 },
    );
    store.state.transcripts.s1 = { ...store.state.transcripts.s1 };
    store.notify("transcript");
    assert.equal(thread.querySelector(".activity-inline [data-subagent-id='w1']"), null, "finished turn subagents stay out of the main chat");
    assert.equal(thread.querySelector(".activity-inline [data-subagent-id='w2']"), null);
    const u3Done = thread.querySelector('[data-steps-open="u3"]');
    assert.ok(u3Done, "an agent-only turn still gets a quiet done row");
    assert.equal(u3Done.textContent.trim(), "Worked 16s · 2 agents›");
    u3Done.click();
    assert.ok(thread.querySelector(".steps-view"), "opening steps shows the turn's finished subagents");
    assert.match(thread.querySelector(".steps-title")?.textContent || "", /2 agents/);
    const w1Btn = thread.querySelector('.steps-body [data-subagent-id="w1"]');
    assert.ok(w1Btn, "finished subagent renders inside Steps");
    w1Btn.click();
    const stepDetail = dom.window.document.querySelector(".agent-detail[open]");
    assert.match(stepDetail?.textContent || "", /All 12 storage tests passed/);
    stepDetail.close();
    assert.equal(dom.window.document.activeElement, thread.querySelector('.steps-body [data-subagent-id="w1"]'), "closing modal restores focus to the step row");
    thread.querySelector("[data-steps-back]").click();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(thread.querySelector(".steps-view"), null);
  }

  // Primes: a run session stays out of the sidebar and its count; its report shows in the conversation.
  {
    const p1 = store.state.projects.find(p => p.id === "p1");
    const listedCount = () => root.querySelectorAll("[data-act='session-row'][data-pid='p1']").length;
    store.set({ openTree: { ...store.state.openTree, p1: true } });
    const before = listedCount();
    p1.sessions.push(
      { id: "run1", title: "labrat: 2026-11-22 08:00", agent: "labrat", agentKind: "run", contextId: "ctx-main", branch: "main", when: "now", streaming: false, children: [] },
      { id: "conv1", title: "labrat", agent: "labrat", agentKind: "conversation", contextId: "ctx-main", branch: "main", when: "now", streaming: false, children: [] },
      { id: "agent1", title: "nightly", agent: "nightly", agentKind: "agent", contextId: "ctx-main", branch: "main", when: "now", streaming: false, children: [] },
    );
    store.notify("state");
    assert.ok(root.querySelector("[data-act='session-row'][data-id='conv1']"), "the conversation is listed");
    assert.equal(root.querySelector("[data-act='session-row'][data-id='run1']"), null, "the run is not");
    assert.ok(root.querySelector("[data-act='session-row'][data-id='agent1']"), "an agent session created through the API is listed, as before primes");
    assert.equal(listedCount(), before + 2);
    store.state.transcripts.conv1 = { streaming: false, seq: 0, records: [{ id: "c1", role: "report", text: "**labrat: 2026-11-22 08:00** · [open the run](/?s=run1)\n\nAll quiet.", at: 1 }] };
    store.set({ view: "chat", projectId: "p1", sessionId: "conv1", chatId: null });
    store.notify("transcript");
    const report = root.querySelector("pi-thread .block.report");
    assert.match(report.textContent, /All quiet\./);
    assert.equal(report.querySelector("a").getAttribute("href"), "/?s=run1");

    const primeGroup = () => root.querySelector("pi-sidebar .row.prime[data-key='prime:labrat']");
    const panel = () => root.querySelector("pi-prime-panel");
    assert.equal(primeGroup(), null);
    const setPrimes = (primes, extra = {}) => {
      state.primes = primes;
      store.set({ primes, ...extra });
    };
    const labratProj = {
      id: "pp-labrat", kind: "folder", name: "labrat", group: "labrat", branches: [],
      contexts: [{ id: "folder", kind: "folder", branch: null, path: "/data/projects/labrat" }],
      sessions: [
        { id: "labrat-conv", title: "labrat", agent: "labrat", agentKind: "conversation", updatedAt: "2026-12-29T05:00:00Z", children: [] },
        { id: "labrat-ephem", title: "triage run", agent: "labrat", agentKind: "run", updatedAt: "2026-12-29T06:00:00Z", children: [] },
      ],
      closed: [{ id: "labrat-old", title: "old check", agent: "labrat", agentKind: "run", updatedAt: "2026-12-28T05:00:00Z" }],
      workspace: "labrat", workspaceState: "running",
    };
    store.state.projects.push(labratProj);
    setPrimes([{ name: "labrat", agent: "labrat", project: "labrat", running: true, pendingApprovals: 1 }]);
    store.set({ primeRuns: [{ run_id: "r1", prime: "labrat", workflow: "__brief__", status: "running" }, { run_id: "r2", prime: "labrat", workflow: "triage", status: "completed" }] });
    store.setSideRoom("primes");
    assert.equal(root.querySelector(".projects-list [data-id='group:labrat']"), null, "prime project is hidden from Projects sidebar");
    assert.ok(root.querySelector("pi-sidebar .row.prime [aria-label='Waiting for your answer']"), "Primes room shows a prime needing approval");
    const primeRows = [...root.querySelectorAll("pi-sidebar .row.conversation[data-agent='labrat']")];
    assert.deepEqual(primeRows.map(row => row.querySelector(".lbl").textContent), ["labrat"], "only the prime's persistent row appears in the sidebar, never ephemeral runs");
    assert.equal(root.querySelector("pi-sidebar [data-id='labrat-ephem']"), null, "ephemeral prime runs stay off the sidebar");
    assert.doesNotMatch(root.querySelector("pi-sidebar .work-list").textContent, /Standing check|Runs & memory/);
    primeRows[0].click();
    assert.equal(store.state.projectId, "pp-labrat", "clicking a prime opens its persistent conversation directly");
    assert.equal(store.state.sessionId, "labrat-conv");
    assert.equal(store.state.primePanelAgent, null, "clicking a prime does not open the modal");
    // Clicking the chat header on a prime session opens the prime header info modal with Workflows, Sessions, and Memory.
    root.querySelector("pi-header [data-act='prime-panel']").click();
    assert.equal(store.state.primePanelAgent, "labrat", "header opens prime info modal");
    panel().querySelector("[data-act='prime-tab'][data-tab='sessions']").click();
    assert.match(panel().textContent, /triage run/, "Sessions tab lists ephemeral runs");
    assert.match(panel().textContent, /old check/, "Sessions tab lists finished runs");
    panel().querySelector("[data-act='open-prime-session'][data-id='labrat-ephem']").click();
    assert.equal(store.state.primePanelAgent, null);
    assert.equal(store.state.sessionId, "labrat-ephem", "clicking an ephemeral run in the header modal opens it");
    store.set({ primePanelAgent: null });

    const bootFetch = globalThis.fetch;
    const approved = [];
    const cancelled = [];
    let activeFollowUp = true;
    globalThis.fetch = async (input, options) => {
      const url = String(input);
      if (url.includes("/api/prime-runner/overview")) {
        const runs = [
          ...(activeFollowUp ? [{
            run_id: "fu-1",
            prime: "labrat",
            workflow: "__follow_up__",
            status: "queued",
            created_at: "2026-11-24T17:00:00.000Z",
            input: { due: "2026-11-24T18:00:00.000Z", note: "Check the <deploy> again" },
            approvals: [],
          }] : []),
          {
            run_id: "wf-1",
            prime: "labrat",
            workflow: "triage",
            status: "waiting_approval",
            created_at: "2026-11-24T16:00:00.000Z",
            approvals: [{ status: "pending", prompt: "Restart pod?" }],
          },
        ];
        return new Response(JSON.stringify({
          configured: true,
          primes: [{ name: "labrat", schedule: "0 */12 * * *", timeZone: "UTC", workflows: [{ name: "triage", description: "Inspect failing pods" }] }],
          runs,
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.includes("/api/prime-runner/primes/labrat/memory")) {
        return new Response(JSON.stringify({ configured: true, core: "# Labrat Core", topics: [], inboxCount: 0 }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.includes("/api/prime-runner/runs/wf-1/approve")) {
        approved.push(options?.method);
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.includes("/api/prime-runner/runs/fu-1/cancel")) {
        cancelled.push([options?.method, url]);
        activeFollowUp = false;
        return new Response(JSON.stringify({ ok: true, runId: "fu-1" }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return bootFetch(input, options);
    };
    try {
      // A prime's past runs and memory are in History.
      root.querySelector("pi-sidebar [data-act='open-browse']").click();
      root.querySelector("pi-browse-panel [data-browse-tab='primes']").click();
      root.querySelector("pi-browse-panel button[data-act='open-prime'][data-agent='labrat']").click();
      for (let i = 0; i < 50 && !panel().querySelector("[data-act='prime-approve']"); i++) await new Promise(resolve => setTimeout(resolve, 10));
      const dialogNode = panel().querySelector(".session-picker");
      assert.ok(dialogNode, "prime panel opens in the shared sheet shell");
      assert.equal(panel().querySelector("[data-act='prime-open-chat']"), null, "legacy Open chat button is removed");
      assert.doesNotMatch(panel().textContent, /PI_WEB_PRIME_RUNNER_URL/, "internal env var error text is not shown");
      assert.ok(panel().querySelector("[data-act='prime-run-now']"));
      assert.ok(panel().querySelector("[data-act='prime-run-workflow'][data-workflow='triage']"));

      const pendingFollowUps = () => [...panel().querySelectorAll(".prime-follow-up")];
      assert.deepEqual(pendingFollowUps().map(r => r.querySelector(".lbl").textContent), ["Check the <deploy> again"]);
      pendingFollowUps()[0].querySelector("button[data-act='prime-cancel-run']").click();
      for (let i = 0; i < 50 && pendingFollowUps().length !== 0; i++) await new Promise(resolve => setTimeout(resolve, 10));
      assert.deepEqual(cancelled, [["POST", "/api/prime-runner/runs/fu-1/cancel"]]);

      panel().querySelector("[data-act='prime-approve'][data-run-id='wf-1']").click();
      for (let i = 0; i < 50 && !approved.length; i++) await new Promise(resolve => setTimeout(resolve, 10));
      assert.deepEqual(approved, ["POST"]);

      panel().querySelector("[data-act='prime-tab'][data-tab='memory']").click();
      assert.equal(panel().querySelector(".session-picker"), dialogNode, "switching tabs patches in place without recreating the modal");
      assert.match(panel().textContent, /Labrat Core/);
    } finally { globalThis.fetch = bootFetch; }

    setPrimes([], { primePanelAgent: null, primeRuns: [] });
    store.state.projects.splice(store.state.projects.indexOf(labratProj), 1);
    p1.sessions.splice(-3);
  }

  {
    dom.setNarrowViewport(true);
    store.set({ view: "chat", drawerOpen: false });
    const rail = root.querySelector("pi-sidebar aside.rail");
    assert.ok(rail, "mobile drawer stays mounted when closed");
    assert.equal(rail.classList.contains("drawer-open"), false);
    assert.equal(rail.inert, true);
    const railScroll = rail.querySelector(".rail-scroll");
    railScroll.scrollTop = 64;
    store.set({ drawerOpen: true });
    assert.equal(root.querySelector("pi-sidebar aside.rail"), rail, "opening mobile drawer reuses mounted rail");
    assert.equal(rail.classList.contains("drawer-open"), true);
    assert.equal(rail.inert, false);
    assert.equal(railScroll.scrollTop, 64, "mobile drawer preserves scroll position");
    store.set({ view: "settings", drawerOpen: false });
    assert.equal(root.querySelector("[data-screen='chat']").classList.contains("covered"), true, "settings covers chat without display:none teardown");
    assert.equal(root.querySelector("[data-screen='chat']").classList.contains("hidden"), false);
    assert.equal(root.querySelector("[data-screen='chat']").inert, true);
    store.set({ view: "chat", drawerOpen: false });
    // Dragging from the left edge pulls the sidebar out with the finger, wherever in the transcript it starts.
    const threadEl = root.querySelector("pi-thread");
    const touch = (el, type, x, y = 200) => {
      const ev = new dom.window.Event(type, { bubbles: true, cancelable: true });
      ev.touches = type === "touchend" ? [] : [{ clientX: x, clientY: y }];
      ev.changedTouches = [{ clientX: x, clientY: y }];
      el.dispatchEvent(ev);
      return ev;
    };
    assert.equal(touch(threadEl, "touchstart", 12).defaultPrevented, true, "the system's Back swipe is refused at the edge");
    touch(threadEl, "touchmove", 100);
    assert.match(rail.style.transform, /translateX\(-212px\)/, "the sidebar follows the finger");
    assert.equal(store.state.drawerOpen, false, "and opens only on release");
    touch(threadEl, "touchmove", 200);
    touch(threadEl, "touchend", 200);
    assert.equal(store.state.drawerOpen, true);
    assert.equal(rail.style.transform, "");
    touch(threadEl, "touchstart", 200);
    touch(threadEl, "touchmove", 390);
    touch(threadEl, "touchend", 390);
    store.set({ drawerOpen: false });
    touch(threadEl, "touchstart", 30);
    touch(threadEl, "touchmove", 32, 260);
    assert.equal(touch(threadEl, "touchmove", 200, 260).defaultPrevented, false, "a scroll that starts at the edge stays a scroll");
    touch(threadEl, "touchend", 200);
    assert.equal(store.state.drawerOpen, false);

    // Swiping a conversation left closes it; a short swipe does nothing; elsewhere the swipe shuts the sidebar.
    const prior = { remoteSessions: store.state.remoteSessions };
    store.set({ drawerOpen: true, remoteSessions: [{ id: "rs-swipe", device: "tau", project: null, title: "Swipe me", waiting: true }] });
    const swipeRow = () => root.querySelector("pi-sidebar .row.conversation[data-id='rs-swipe']");
    const swipe = (el, by) => { touch(el, "touchstart", 280); touch(el, "touchmove", 280 - by); touch(el, "touchend", 280 - by); };
    swipe(swipeRow(), 60);
    assert.equal(store.state.confirm, null);
    assert.equal(store.state.drawerOpen, true);
    swipe(swipeRow(), 130);
    assert.deepEqual([store.state.confirm.type, store.state.confirm.id], ["closeRemote", "rs-swipe"]);
    store.set({ confirm: null, ...prior });
    swipe(rail.querySelector(".room-rail"), 160);
    assert.equal(store.state.drawerOpen, false);

    // On a phone, switching conversations adds no Back step, and Back never jumps to another one.
    {
      const { selectSession } = await import("../public/js/shell.js");
      const opened = { projectId: store.state.projectId, sessionId: store.state.sessionId, chatId: store.state.chatId };
      const p1 = store.state.projects.find(p => p.id === "p1");
      const [first, second] = ["s-first", "s-second"];
      for (const id of [first, second]) p1.sessions.push({ id, title: id, children: [] });
      selectSession("p1", first);
      const steps = dom.window.history.length;
      selectSession("p1", second);
      assert.equal(dom.window.history.length, steps);
      dom.window.history.replaceState(null, "", `/?s=${first}`);
      dom.window.dispatchEvent(new dom.window.PopStateEvent("popstate"));
      assert.equal(store.state.sessionId, second);
      assert.equal(new URL(dom.window.location.href).searchParams.get("s"), second);
      store.set(opened);
      p1.sessions.splice(-2);
    }

    // Scroll-to-bottom button appears when scrolled far up and scrolls back to bottom on click.
    const scroller = root.querySelector("[data-screen='chat'] .scrollable");
    const scrollBtn = root.querySelector("[data-act='scroll-bottom']");
    assert.ok(scrollBtn, "scroll-to-bottom button is rendered");
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => 2000 });
    Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => 600 });
    scroller.scrollTop = 400;
    scroller.dispatchEvent(new dom.window.Event("scroll"));
    assert.equal(scrollBtn.classList.contains("hidden"), false, "down arrow appears when scrolled far up");
    scrollBtn.click();
    assert.equal(scroller.scrollTop, 2000, "clicking down arrow scrolls to bottom");
    assert.equal(scrollBtn.classList.contains("hidden"), true, "down arrow hides after scrolling to bottom");

    dom.setNarrowViewport(false);
  }

  // Ordinary file:// links stay inline without card spam; explicit ?attach links render Open + Download cards.
  {
    const { store } = await import("../public/js/store.js");
    const activeId = store.activeKey();
    assert.ok(activeId, "an active session is open");
    store.transcript(activeId).records = [{
      id: "att-plain",
      role: "assistant",
      text: "Edited [index.ts](file:///Users/brain/dev/pi-reload-all/index.ts).",
      at: Date.now(),
    }];
    store.notify("transcript");
    assert.equal(root.querySelector(".file-attachment"), null, "ordinary file:// prose links do not generate attachment cards");

    const rec = {
      id: "att-1",
      role: "assistant",
      text: "Open [deck.html](file:///Users/brain/dev/facts/docs/deck.html?attach) right here.",
      at: Date.now(),
    };
    store.transcript(activeId).records = [rec];
    store.notify("transcript");
    const card = root.querySelector(".file-attachment");
    assert.ok(card, "file attachment card is rendered for opted-in ?attach file:// links");
    assert.equal(card.querySelector(".file-attachment-name")?.textContent, "deck.html");
    assert.equal(card.querySelector(".file-attachment-ext")?.textContent, "HTML");
    const openLink = card.querySelector(".file-attachment-btn.primary");
    assert.equal(openLink?.getAttribute("href"), `/api/sessions/${encodeURIComponent(activeId)}/file?path=%2FUsers%2Fbrain%2Fdev%2Ffacts%2Fdocs%2Fdeck.html`);
    const dlLink = card.querySelector("a[download='deck.html']");
    assert.equal(dlLink?.getAttribute("href"), `/api/sessions/${encodeURIComponent(activeId)}/file?path=%2FUsers%2Fbrain%2Fdev%2Ffacts%2Fdocs%2Fdeck.html&download=1`);
  }

  // Theme setting defaults to system (auto OS dark/light) and switches cleanly between system, light, and dark.
  {
    const { store } = await import("../public/js/store.js");
    store.set({ view: "settings", settingsCategory: "appearance" });
    const systemBtn = root.querySelector("[data-theme-choice='system']");
    const lightBtn = root.querySelector("[data-theme-choice='light']");
    const darkBtn = root.querySelector("[data-theme-choice='dark']");
    assert.ok(systemBtn && lightBtn && darkBtn, "Appearance renders System, Light, and Dark theme buttons");
    assert.equal(systemBtn.getAttribute("aria-pressed"), "true", "System (auto) theme is selected by default");

    lightBtn.click();
    assert.equal(dom.window.document.documentElement.dataset.theme, "light");
    assert.equal(lightBtn.getAttribute("aria-pressed"), "true");
    assert.equal(systemBtn.getAttribute("aria-pressed"), "false");

    darkBtn.click();
    assert.equal(dom.window.document.documentElement.dataset.theme, "dark");
    assert.equal(darkBtn.getAttribute("aria-pressed"), "true");

    systemBtn.click();
    assert.equal(dom.window.document.documentElement.dataset.theme, "system");
    assert.equal(systemBtn.getAttribute("aria-pressed"), "true");

    store.set({ view: "chat", settingsCategory: null });
  }

  // New modal separates optional Project chips (no fake Machine project) from Where targets, and Machines room distinguishes host-offline.
  {
    const { store } = await import("../public/js/store.js");
    const { openNew } = await import("../public/js/new-panel.js");
    store.set({
      remoteMachines: [{ device: "tau", online: true, capabilities: { spawn: true, history: true }, projects: [{ name: "homelab" }] }],
      remoteSessions: [{ id: "rs-mac", device: "macbook", project: null, title: "Live on macbook", streaming: false }],
    });
    openNew({ project: null, target: null });
    const modal = root.querySelector("pi-new-panel");
    const projectLabels = [...modal.querySelectorAll("[data-act='about']")].map(b => b.textContent);
    assert.equal(projectLabels[0], "None");
    assert.ok(!projectLabels.includes("Machine"), "Machine is not lumped in as a pseudo-project");
    const whereIds = [...modal.querySelectorAll("[data-act='target']")].map(b => b.dataset.target);
    assert.deepEqual(whereIds, ["chat", "machine:tau"], "Where offers Quick chat and spawnable machines when no project is picked");
    store.set({ newPanel: null });

    store.setSideRoom("machines");
    const macHeading = root.querySelector("pi-sidebar .row.machine[data-device='macbook'] .count");
    assert.equal(macHeading?.textContent, "1 · host offline", "machine with live sessions but disconnected host daemon is not labeled offline");

    // Incoming and outgoing DMs arrive collapsed with a small preview and expand on click.
    const activeId = store.activeKey();
    const longDm = "Handing off **UX tweaks** for [pi-web](https://example.test) — full details follow in paragraph two.\n\nSecond paragraph only visible once expanded.";
    store.transcript(activeId).records = [
      { id: "dm-1", role: "dm", direction: "in", peer: "pi:brain", text: longDm, at: Date.now() },
      { id: "dm-2", role: "dm", direction: "out", peer: "pi:brain", text: "Opened PR #129", at: Date.now() },
    ];
    store.notify("transcript");
    let dmCards = [...root.querySelectorAll("pi-thread .block.dm")];
    assert.equal(dmCards.length, 2, "incoming and outgoing DM cards render in the thread");
    assert.match(dmCards[0].textContent, /DM from pi:brain/);
    assert.equal(dmCards[0].querySelector(".dm-head").getAttribute("aria-expanded"), "false", "incoming DM starts collapsed");
    assert.equal(dmCards[0].querySelector(".dm-body"), null, "collapsed DM omits full markdown body");
    assert.match(dmCards[0].querySelector(".dm-preview")?.textContent || "", /Handing off UX tweaks for pi-web/);
    assert.match(dmCards[1].textContent, /DM to pi:brain/);
    assert.equal(dmCards[1].querySelector(".dm-head").getAttribute("aria-expanded"), "false", "outgoing DM starts collapsed");
    assert.match(dmCards[1].querySelector(".dm-preview")?.textContent || "", /Opened PR #129/);
    dmCards[0].querySelector(".dm-head").click();
    dmCards = [...root.querySelectorAll("pi-thread .block.dm")];
    assert.equal(dmCards[0].querySelector(".dm-head").getAttribute("aria-expanded"), "true", "clicking DM expands it");
    assert.equal(dmCards[0].querySelector(".dm-preview"), null, "preview hides while expanded");
    assert.match(dmCards[0].querySelector(".dm-body")?.textContent || "", /Second paragraph only visible once expanded/);
    assert.equal(dmCards[1].querySelector(".dm-body"), null, "other DMs stay collapsed");
    dmCards[0].querySelector(".dm-head").click();
    dmCards = [...root.querySelectorAll("pi-thread .block.dm")];
    assert.equal(dmCards[0].querySelector(".dm-head").getAttribute("aria-expanded"), "false", "clicking again collapses it");
    assert.equal(dmCards[0].querySelector(".dm-body"), null);
  }

  dom.window.close();
});
