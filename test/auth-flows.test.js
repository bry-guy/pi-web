import assert from "node:assert/strict";
import { test } from "node:test";
import { AuthFlowManager } from "../server/auth-flows.js";

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function supervisor() {
  return {
    async listProviders() {
      return [{
        id: "test-provider",
        authMethods: [{ id: "oauth", label: "Test OAuth" }],
      }];
    },
    async loginProvider(_providerId, _type, interaction) {
      interaction.notify({ type: "auth_url", url: "https://example.test/login?state=not-a-secret", instructions: "Open the test page." });
      const value = await interaction.prompt({ type: "secret", message: "Enter test value" });
      assert.equal(value, "accepted");
    },
  };
}

test("auth flow bridges prompts and never exposes submitted secrets", async () => {
  const manager = new AuthFlowManager(supervisor());
  const flow = await manager.start("test-provider", "oauth");
  await wait(5);
  let view = flow.view();
  assert.equal(view.state, "waiting_input");
  assert.equal(view.prompt.type, "secret");
  assert.equal(view.notification.type, "auth_url");
  assert.doesNotMatch(JSON.stringify(view), /accepted/);

  flow.submit(view.prompt.id, "accepted");
  await wait(10);
  view = flow.view();
  assert.equal(view.state, "complete");
  assert.doesNotMatch(JSON.stringify(view), /accepted/);
});

test("auth flow rejects stale prompts and only allows one active flow", async () => {
  const manager = new AuthFlowManager(supervisor());
  const flow = await manager.start("test-provider", "oauth");
  await wait(5);
  assert.throws(() => flow.submit("p_stale", "x"), error => error.code === "stale_auth_prompt");
  await assert.rejects(() => manager.start("test-provider", "oauth"), error => error.code === "auth_flow_active");
  flow.cancel();
  await wait(5);
  assert.equal(flow.view().state, "cancelled");
});

test("auth flow validates select values", async () => {
  const fake = {
    async listProviders() { return [{ id: "select-provider", authMethods: [{ id: "oauth" }] }]; },
    async loginProvider(_id, _type, interaction) {
      const value = await interaction.prompt({ type: "select", message: "Choose", options: [{ id: "one", label: "One" }] });
      assert.equal(value, "one");
    },
  };
  const manager = new AuthFlowManager(fake);
  const flow = await manager.start("select-provider", "oauth");
  await wait(5);
  assert.throws(() => flow.submit(flow.view().prompt.id, "two"), error => error.code === "invalid_auth_option");
  flow.submit(flow.view().prompt.id, "one");
  await wait(5);
  assert.equal(flow.view().state, "complete");
});

test("auth flow preserves auth_url when a secondary info or progress notice follows", async () => {
  const fake = {
    async listProviders() { return [{ id: "google-ai-ultra", authMethods: [{ id: "oauth" }] }]; },
    async loginProvider(_id, _type, interaction) {
      interaction.notify({ type: "auth_url", url: "https://accounts.google.com/o/oauth2/v2/auth?state=abc" });
      interaction.notify({
        type: "info",
        message: "Requests on the Google AI Ultra plan follow Google's Unpaid Services terms.",
        links: [{ label: "Unpaid Services terms", url: "https://ai.google.dev/gemini-api/terms#unpaid-services" }],
      });
      interaction.notify({ type: "progress", message: "Waiting for browser callback…" });
      interaction.notify({ type: "progress", message: "Still waiting…" });
      const value = await interaction.prompt({
        type: "text",
        message: "Continue with Google in your browser.",
        placeholder: "http://127.0.0.1:38259/oauth2callback",
      });
      assert.equal(value, "http://127.0.0.1:38259/oauth2callback?code=ok&state=abc");
    },
  };
  const manager = new AuthFlowManager(fake);
  const flow = await manager.start("google-ai-ultra", "oauth");
  await wait(5);
  const view = flow.view();
  assert.equal(view.state, "waiting_input");
  assert.equal(view.notification.type, "auth_url");
  assert.equal(view.notification.url, "https://accounts.google.com/o/oauth2/v2/auth?state=abc");
  assert.equal(view.notices.length, 2);
  assert.equal(view.notices[0].type, "info");
  assert.match(view.notices[0].message, /Unpaid Services terms/);
  assert.deepEqual(view.notices[0].links, [{ label: "Unpaid Services terms", url: "https://ai.google.dev/gemini-api/terms#unpaid-services" }]);
  assert.deepEqual(view.notices[1], { type: "progress", message: "Still waiting…" });

  flow.submit(view.prompt.id, "http://127.0.0.1:38259/oauth2callback?code=ok&state=abc");
  await wait(10);
  assert.equal(flow.view().state, "complete");
});
