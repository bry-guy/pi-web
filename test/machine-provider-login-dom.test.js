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

test("remote slash picker and typed login open the device modal without sending a transcript message", async t => {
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
  const calls = [];
  const flow = { id: "flow-1", state: "pending", notification: { type: "device_code", userCode: "DEMO-1234", verificationUri: "https://auth.openai.com/codex/device" } };
  globalThis.fetch = async (path, init = {}) => {
    calls.push({ path, method: init.method, body: init.body && JSON.parse(init.body) });
    if (path === "/api/sessions/r-tau/commands") return Response.json({ commands: [{ name: "login" }] });
    if (path === "/api/sessions/r-tau/command") return Response.json({ action: "machine-login", device: "tau", hostId: "host-tau" });
    if (path === "/api/sessions/r-tau/provider-login") {
      if (++starts > 1) await new Promise(resolve => { releaseStart = resolve; });
      return Response.json({ flow });
    }
    if (path === "/api/auth-flows/flow-1") return Response.json(init.method === "DELETE" ? { ok: true } : { flow });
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
  assert.match(dialog.textContent, /does not change pi-web or its workers/);
  assert.equal(starts, 0);
  dialog.querySelector("[data-login-start]").click();
  await waitFor(() => dialog.textContent.includes("DEMO-1234"));
  assert.deepEqual(calls.find(item => item.path.endsWith("/provider-login")).body, { device: "tau", hostId: "host-tau", providerId: "openai-codex" });
  assert.equal(dialog.querySelector("a").href, flow.notification.verificationUri);
  assert.equal(dialog.querySelector("[data-auth-input]"), null);
  dialog.dispatchEvent(new window.Event("cancel", { cancelable: true }));
  assert.equal(dialog.hasAttribute("open"), false);
  assert.doesNotMatch(dialog.textContent, /DEMO-1234/);
  assert.equal(calls.filter(item => item.method === "DELETE").length, 1);

  type("/login");
  composer.querySelector(".send-btn").click();
  await waitFor(() => dialog.hasAttribute("open"));
  dialog.querySelector("[data-login-start]").click();
  await waitFor(() => releaseStart);
  store.set({ remoteSessionId: "r-other" });
  assert.equal(dialog.hasAttribute("open"), false);
  releaseStart();
  await waitFor(() => calls.filter(item => item.method === "DELETE").length === 2);
  assert.equal(dialog.hasAttribute("open"), false);
  assert.equal(calls.some(item => /\/(message|providers\/[^/]+\/login)$/.test(item.path)), false);
  assert.deepEqual(store.transcript("r-tau").records, []);
});
