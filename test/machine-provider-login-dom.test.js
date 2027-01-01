import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { JSDOM } from "jsdom";

const waitFor = async check => {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await sleep(10);
  }
  assert.fail("timed out waiting for login UI");
};

test("remote slash picker and typed login support multi-provider picker, codex device code, and google-ai-ultra code submission", async t => {
  const dom = new JSDOM("<!doctype html><body></body>", { url: "http://pi-web.test/", pretendToBeVisual: true });
  const { window } = dom;
  t.after(() => window.close());
  for (const name of ["window", "document", "location", "navigator", "history", "HTMLElement", "customElements", "localStorage", "sessionStorage", "Event", "Node", "CustomEvent"]) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: name === "window" ? window : window[name] });
  }
  globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  globalThis.requestAnimationFrame = window.requestAnimationFrame.bind(window);
  let releaseStart;
  let starts = 0;
  let ultraSubmitted = false;
  const calls = [];
  const codexFlow = { id: "flow-1", providerId: "openai-codex", state: "pending", notification: { type: "device_code", userCode: "DEMO-1234", verificationUri: "https://auth.openai.com/codex/device" } };
  const ultraWaitingFlow = {
    id: "flow-ultra",
    providerId: "google-ai-ultra",
    state: "waiting_input",
    notification: { type: "auth_url", url: "https://accounts.google.com/o/oauth2/v2/auth?x=1", instructions: "Sign in with Google." },
    notices: [{ type: "info", message: "Unpaid Services terms apply." }],
    prompt: { id: "p_1", type: "manual_code", message: "Paste callback URL", placeholder: "http://localhost:8085/oauth2callback?code=..." },
  };
  globalThis.fetch = async (path, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ path, method: init.method, body });
    if (path === "/api/sessions/r-tau/commands") return Response.json({ commands: [{ name: "login", argumentHint: "[provider]" }] });
    if (path === "/api/sessions/r-tau/command") {
      const providerId = body?.text === "/login google-ai-ultra" ? "google-ai-ultra" : undefined;
      return Response.json({ action: "machine-login", device: "tau", hostId: "host-tau", ...(providerId ? { providerId } : {}) });
    }
    if (path === "/api/sessions/r-tau/provider-login/providers") {
      return Response.json({
        source: "machine",
        providers: [
          { id: "google-ai-ultra", name: "Google AI Ultra", configured: false, sourceLabel: null, authMethods: [{ id: "oauth", label: "Google AI Ultra", subscription: true }] },
          { id: "antigravity", name: "Antigravity", configured: false, sourceLabel: null, authMethods: [{ id: "oauth", label: "Antigravity (Google)", subscription: true }], installed: true },
          { id: "anthropic", name: "Anthropic", configured: false, sourceLabel: null, authMethods: [{ id: "oauth", label: "Anthropic (Claude Pro/Max)", subscription: true }] },
          { id: "openai-codex", name: "ChatGPT Codex", configured: false, sourceLabel: null, authMethods: [{ id: "oauth", label: "ChatGPT Codex", subscription: true }] },
        ],
      });
    }
    if (path === "/api/sessions/r-tau/provider-login") {
      if (body?.providerId === "google-ai-ultra") return Response.json({ flow: ultraWaitingFlow });
      if (++starts > 1) await new Promise(resolve => { releaseStart = resolve; });
      return Response.json({ flow: codexFlow });
    }
    if (path === "/api/auth-flows/flow-1") return Response.json(init.method === "DELETE" ? { ok: true } : { flow: codexFlow });
    if (path === "/api/auth-flows/flow-ultra/input") {
      ultraSubmitted = true;
      return Response.json({ flow: { id: "flow-ultra", providerId: "google-ai-ultra", state: "complete" } });
    }
    if (path === "/api/auth-flows/flow-ultra") {
      return Response.json(init.method === "DELETE" ? { ok: true } : { flow: ultraSubmitted ? { id: "flow-ultra", providerId: "google-ai-ultra", state: "complete" } : ultraWaitingFlow });
    }
    return Response.json({});
  };

  await import("../public/js/thread.js");
  await import("../public/js/machine-provider-login.js");
  const { store } = await import("../public/js/store.js");
  store.set({ view: "chat", remoteSessionId: "r-tau", remoteSessions: [{ id: "r-tau", device: "tau" }, { id: "r-other", device: "other" }] });
  document.body.innerHTML = "<pi-composer></pi-composer><pi-machine-provider-login></pi-machine-provider-login>";
  const composer = document.querySelector("pi-composer");
  const editor = composer.querySelector("textarea");
  const dialog = document.querySelector("dialog");
  const type = text => { editor.value = text; editor.dispatchEvent(new window.Event("input", { bubbles: true })); };
  type("/lo");
  await waitFor(() => composer.querySelector(".command-option")?.textContent.includes("/login"));
  composer.querySelector(".command-option").click();
  await waitFor(() => dialog.hasAttribute("open"));
  assert.match(dialog.textContent, /Sign in on tau/);
  assert.match(dialog.textContent, /Google AI Ultra/);
  assert.match(dialog.textContent, /Antigravity/);
  assert.match(dialog.textContent, /Anthropic/);
  assert.match(dialog.textContent, /ChatGPT Codex/);
  assert.equal(starts, 0);
  dialog.querySelector('[data-login-start][data-provider-id="openai-codex"]').click();
  await waitFor(() => dialog.textContent.includes("DEMO-1234"));
  assert.deepEqual(calls.find(item => item.path.endsWith("/provider-login")).body, { device: "tau", hostId: "host-tau", providerId: "openai-codex" });
  assert.equal(dialog.querySelector("a").href, codexFlow.notification.verificationUri);
  assert.equal(dialog.querySelector("[data-auth-input]"), null);
  dialog.dispatchEvent(new window.Event("cancel", { cancelable: true }));
  assert.equal(dialog.hasAttribute("open"), false);
  assert.doesNotMatch(dialog.textContent, /DEMO-1234/);
  assert.equal(calls.filter(item => item.method === "DELETE").length, 1);

  type("/login google-ai-ultra");
  composer.querySelector(".send-btn").click();
  await waitFor(() => dialog.hasAttribute("open") && dialog.querySelector("[data-auth-input]"));
  assert.match(dialog.textContent, /Unpaid Services terms apply/);
  assert.equal(dialog.querySelector("a").href, ultraWaitingFlow.notification.url);
  dialog.querySelector("[data-auth-input]").value = "http://localhost:8085/oauth2callback?code=good";
  dialog.querySelector("[data-auth-submit]").click();
  await waitFor(() => dialog.textContent.includes("Signed in on tau"));
  const inputCall = calls.find(item => item.path === "/api/auth-flows/flow-ultra/input");
  assert.deepEqual(inputCall.body, { promptId: "p_1", value: "http://localhost:8085/oauth2callback?code=good" });
  dialog.querySelector("[data-login-close]").click();
  await waitFor(() => !dialog.hasAttribute("open"));

  type("/login");
  composer.querySelector(".send-btn").click();
  await waitFor(() => dialog.hasAttribute("open"));
  dialog.querySelector('[data-login-start][data-provider-id="openai-codex"]').click();
  await waitFor(() => releaseStart);
  store.set({ remoteSessionId: "r-other" });
  assert.equal(dialog.hasAttribute("open"), false);
  releaseStart();
  await waitFor(() => calls.filter(item => item.method === "DELETE").length === 2);
  assert.equal(dialog.hasAttribute("open"), false);
  assert.equal(calls.some(item => /\/(message|providers\/[^/]+\/login)$/.test(item.path)), false);
  assert.deepEqual(store.transcript("r-tau").records, []);
});
