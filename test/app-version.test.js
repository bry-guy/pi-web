import test from "node:test";
import assert from "node:assert/strict";

import { JSDOM, VirtualConsole } from "jsdom";

// jsdom reports a reload as "not implemented", which is how these tests see one.
let reloads = 0;
const virtualConsole = new VirtualConsole();
virtualConsole.on("jsdomError", error => { if (/navigation/i.test(error.message)) reloads += 1; });
const dom = new JSDOM('<!doctype html><html><head><meta name="pi-build" content="v1"></head><body><textarea></textarea></body></html>', { url: "http://pi-web.test/", virtualConsole });
Object.assign(globalThis, {
  window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, customElements: dom.window.customElements,
  location: dom.window.location, sessionStorage: dom.window.sessionStorage, localStorage: dom.window.localStorage,
  EventSource: class { close() {} },
});
globalThis.setInterval = () => ({ unref() {} });
const { store } = await import("../public/js/store.js");
const { api, resumeConnection } = await import("../public/js/api.js");

let latest = "v1";
Object.assign(api, {
  health: async () => ({ ok: true }),
  uiHealth: async () => ({ ok: true, buildId: latest }),
  state: async () => { throw new Error("not needed here"); },
});
const comeBack = async () => { resumeConnection(); await new Promise(resolve => setTimeout(resolve, 20)); };

test("coming back after a deploy reloads the app, unless that would lose something", async () => {
  await comeBack();
  assert.equal(reloads, 0, "the same version stays");
  assert.equal(store.state.updateAvailable, false);

  latest = "v2";
  const field = document.querySelector("textarea");
  const holds = {
    "text in a field": [() => { field.value = "half a thought"; }, () => { field.value = ""; }],
    "a draft in another conversation": [() => { store.state.drafts.s1 = { text: "later", attachments: [] }; }, () => { delete store.state.drafts.s1; }],
    "a message on its way": [() => { store.state.transcripts.s1 = { records: [{ id: "p", role: "user", text: "go", pending: true }] }; }, () => { delete store.state.transcripts.s1; }],
    "an open dialog": [() => document.body.classList.add("modal-open"), () => document.body.classList.remove("modal-open")],
    "settings": [() => { store.state.view = "settings"; }, () => { store.state.view = "chat"; }],
    "a page that stays old after a reload": [() => sessionStorage.setItem("pi-web:reloaded-for", "v2"), () => sessionStorage.clear()],
  };
  for (const [what, [set, clear]] of Object.entries(holds)) {
    store.state.updateAvailable = false;
    set();
    await comeBack();
    assert.equal(reloads, 0, `${what} is kept`);
    assert.equal(store.state.updateAvailable, true, `${what}: the reload is offered instead`);
    clear();
  }

  await comeBack();
  assert.equal(reloads, 1);
});
