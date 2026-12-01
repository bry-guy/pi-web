import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";

function setupDom() {
  const dom = new JSDOM("<!doctype html><html><body><pi-app></pi-app></body></html>", {
    url: "http://127.0.0.1:3141/",
  });
  for (const key of ["window", "document", "HTMLElement", "customElements", "Event", "CustomEvent", "KeyboardEvent", "MutationObserver", "localStorage", "sessionStorage", "history", "location", "navigator", "Node"]) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: dom.window[key] });
  }
  globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  globalThis.requestAnimationFrame = fn => setTimeout(() => fn(Date.now()), 0);
  globalThis.cancelAnimationFrame = id => clearTimeout(id);
  globalThis.EventSource = class { close() {} };
  return dom;
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("responsive UI behaviors: loading state, context dedupe, optimistic pickers, repo debounce, background sync", async () => {
  const dom = setupDom();
  let releaseTranscript = null;
  let releaseNewChat = null;
  let releaseThinking = null;
  let failThinking = false;
  const calls = [];

  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url), "http://127.0.0.1:3141/");
    const method = init.method || "GET";
    calls.push(`${method} ${u.pathname}${u.search}`);
    if (u.pathname === "/api/state") {
      return json({
        projects: [],
        chats: [
          { id: "c1", title: "First chat", when: "now", model: "claude" },
          { id: "c2", title: "Second chat", when: "now", model: "claude" },
        ],
        models: [{ id: "claude", name: "Claude", provider: "anthropic", available: true }],
        repositorySources: { default: "github", sources: [{ id: "github", configured: true, authenticated: true, owner: "bry-guy" }] },
      });
    }
    if (u.pathname === "/api/sessions/c1/transcript") {
      return json({ records: [{ id: "u1", role: "user", text: "hi" }, { id: "a1", role: "assistant", text: "hello" }], seq: 1, streaming: false });
    }
    if (u.pathname === "/api/sessions/c2/transcript") {
      await new Promise(resolve => { releaseTranscript = resolve; });
      return json({ records: [{ id: "u2", role: "user", text: "second" }], seq: 1, streaming: false });
    }
    if (u.pathname === "/api/sessions/c1/context") {
      return json({ used: 10000, window: 100000, remaining: 90000, percent: 10, input: 8000, cacheRead: 2000, cacheWrite: 0, model: "claude" });
    }
    if (u.pathname === "/api/sessions/c2/context") {
      return json({ used: 42000, window: 100000, remaining: 58000, percent: 42, input: 40000, cacheRead: 2000, cacheWrite: 0, model: "claude" });
    }
    if (u.pathname.endsWith("/thinking") && method === "GET") {
      return json({ level: "medium", levels: ["off", "low", "medium", "high"], supported: true });
    }
    if (u.pathname.endsWith("/thinking") && method === "POST") {
      await new Promise(resolve => { releaseThinking = resolve; });
      if (failThinking) return json({ error: "failed" }, 500);
      const body = JSON.parse(init.body || "{}");
      return json({ level: body.level, levels: ["off", "low", "medium", "high"], supported: true });
    }
    if (u.pathname === "/api/chats" && method === "POST") {
      await new Promise(resolve => { releaseNewChat = resolve; });
      return json({ id: "c3" });
    }
    if (u.pathname === "/api/sessions/c3/transcript") return json({ records: [], seq: 0, streaming: false });
    if (u.pathname === "/api/sessions/c3/context") return json({ used: 0, window: 100000, remaining: 100000, percent: 0 });
    if (u.pathname === "/api/github/repos") {
      return json({ repos: [{ name: "pi-web", fullName: "bry-guy/pi-web", private: false }], nextPage: null });
    }
    if (u.pathname === "/api/remote-workspaces/grants") return json({ grants: [] });
    return json({});
  };

  await import("../public/js/shell.js");
  await import("../public/js/thread.js");
  await import("../public/js/repo-picker.js");
  await import("../public/js/settings.js");
  await import("../public/js/files.js");
  await import("../public/js/dialogs.js");
  await import("../public/js/session-picker.js");
  await import("../public/js/project-menu.js");
  await import("../public/js/app.js");

  const { store } = await import("../public/js/store.js");
  const { applyEvent, refreshState } = await import("../public/js/api.js");
  const { newChat, selectChat } = await import("../public/js/shell.js");

  const root = dom.window.document.querySelector("pi-app");
  await refreshState();

  // 1. Select c1 and let it settle
  selectChat("c1");
  await new Promise(r => setTimeout(r, 30));
  assert.match(root.querySelector("pi-context-meter").textContent, /10%/);

  // 2. Streaming text deltas on c1 must NOT hammer /context
  const c1ContextBefore = calls.filter(c => c === "GET /api/sessions/c1/context").length;
  applyEvent({ v: 1, seq: 2, sessionId: "c1", type: "turn_start" });
  for (let i = 0; i < 5; i++) {
    applyEvent({ v: 1, seq: 3 + i, sessionId: "c1", type: "text_delta", messageId: "a2", delta: "word " });
  }
  await new Promise(r => setTimeout(r, 20));
  assert.equal(calls.filter(c => c === "GET /api/sessions/c1/context").length, c1ContextBefore, "streaming deltas do not refetch /context");

  // 3. Background session_switched must NOT download transcript for non-active session
  const bgBefore = calls.filter(c => c.includes("/sessions/bg-huge/transcript")).length;
  applyEvent({ v: 1, seq: 10, sessionId: "bg-huge", type: "session_switched", toSessionId: "bg-huge" });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(calls.filter(c => c.includes("/sessions/bg-huge/transcript")).length, bgBefore, "non-active session_switched does not download transcript");

  // 4. Switching to uncached c2 shows loading state (not greeting), clears stale 10% meter, and fetches /context once in parallel
  selectChat("c2");
  assert.ok(root.querySelector("pi-thread .thread-loading"), "loading indicator shows instead of empty greeting");
  assert.doesNotMatch(root.querySelector("pi-thread").textContent, /What shall we build/);
  assert.doesNotMatch(root.querySelector("pi-context-meter").textContent, /10%/, "stale context meter cleared immediately");
  assert.equal(calls.filter(c => c === "GET /api/sessions/c2/context").length, 1, "starts /context immediately in parallel with transcript");
  releaseTranscript();
  await new Promise(r => setTimeout(r, 30));
  assert.match(root.querySelector("pi-thread").textContent, /second/);
  assert.match(root.querySelector("pi-context-meter").textContent, /42%/);
  assert.equal(calls.filter(c => c === "GET /api/sessions/c2/context").length, 1, "does not duplicate /context when transcript finishes");

  // 5. Thinking picker updates optimistically and reverts on error
  root.querySelector("pi-thinking-picker [data-thinking-toggle]").click();
  failThinking = true;
  root.querySelector("pi-thinking-picker [data-thinking-level='high']").click();
  assert.equal(root.querySelector("pi-thinking-picker [data-thinking-toggle]").textContent.trim(), "high", "optimistic update on frame 1");
  assert.equal(root.querySelector("pi-thinking-picker .thinking-popover"), null, "popover closes immediately");
  releaseThinking();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(root.querySelector("pi-thinking-picker [data-thinking-toggle]").textContent.trim(), "medium", "reverts on server error");

  // 6. Double-clicking New chat only sends one POST /api/chats and shows busy state
  const p1 = newChat();
  const p2 = newChat();
  assert.equal(root.querySelector(".rail [data-act='new-chat']").disabled, true);
  assert.match(root.querySelector(".rail [data-act='new-chat']").textContent, /Creating chat/);
  releaseNewChat();
  await Promise.all([p1, p2]);
  assert.equal(calls.filter(c => c === "POST /api/chats").length, 1);

  // 7. Repo picker debounces search typing and shows loading text before first answer
  calls.length = 0;
  store.set({ repoPickerOpen: true, repoPickerSource: "github" });
  await new Promise(r => setTimeout(r, 20));
  calls.length = 0;
  const filter = root.querySelector("pi-repo-picker .modal-filter");
  for (const val of ["p", "pi", "pi-", "pi-w", "pi-web"]) {
    filter.value = val;
    filter.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  }
  await new Promise(r => setTimeout(r, 300));
  assert.equal(calls.filter(c => c.startsWith("GET /api/github/repos")).length, 1, "debounces rapid typing to one GitHub query");
  await root.querySelector("pi-repo-picker").dismiss();
});
