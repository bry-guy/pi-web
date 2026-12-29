import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import modelTiersExtension from "../server/extensions/model-tiers.js";
import { RealSupervisor } from "../server/supervisor/real.js";

function makeRegistry(models, configuredProviders = new Set(models.map(m => m.provider))) {
  return {
    find(provider, id) {
      return models.find(m => m.provider === provider && m.id === id) || null;
    },
    hasConfiguredAuth(model) {
      return configuredProviders.has(model.provider);
    },
  };
}

function loadExtension() {
  const virtualModels = new Map();
  const handlers = new Map();
  modelTiersExtension({
    registerVirtualModel(def) { virtualModels.set(`${def.provider}/${def.id}`, def); },
    on(event, fn) { handlers.set(event, fn); },
  });
  return { virtualModels, handlers };
}

test("model-tiers extension routes in priority order, respects agy sign-in, and fails over with cooldowns", () => {
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-model-tiers-"));
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  const prevAgy = globalThis.__piWebAgySignIn;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const { virtualModels, handlers } = loadExtension();
    assert.ok(virtualModels.has("tier/main"));
    assert.ok(virtualModels.has("tier/notary"));
    const main = virtualModels.get("tier/main");
    const onMessageEnd = handlers.get("message_end");

    const catalog = [
      { provider: "antigravity", id: "gemini-4-neon" },
      { provider: "anthropic", id: "claude-opus-5-6" },
      { provider: "anthropic", id: "claude-sonnet-5-5" },
      { provider: "openai-codex", id: "gpt-6.3-astra" },
    ];
    const registry = makeRegistry(catalog);

    // When agy is not signed in, antigravity is skipped and tier/main chooses anthropic.
    globalThis.__piWebAgySignIn = { signedIn: false };
    const first = main.route({ reason: "initial", thinkingLevel: "high" }, { modelRegistry: registry });
    assert.equal(`${first.model.provider}/${first.model.id}`, "anthropic/claude-opus-5-6");
    assert.equal(first.thinkingLevel, "high");

    // When agy signs in, antigravity takes priority over anthropic.
    globalThis.__piWebAgySignIn = { signedIn: true };
    const withAgy = main.route({ reason: "initial", thinkingLevel: "medium" }, { modelRegistry: registry });
    assert.equal(`${withAgy.model.provider}/${withAgy.model.id}`, "antigravity/gemini-4-neon");

    // Rate-limit / quota failure records a cooldown under PI_CODING_AGENT_DIR and rewrites the error so Pi retries.
    const rewritten = onMessageEnd({
      message: {
        role: "assistant",
        provider: "antigravity",
        model: "gemini-4-neon",
        stopReason: "error",
        errorMessage: "429 rate limit exceeded",
      },
    }, { model: { provider: "tier", id: "main" }, modelRegistry: registry });
    assert.match(rewritten.message.errorMessage, /trying anthropic\/claude-opus-5-6/);
    assert.ok(fs.existsSync(path.join(agentDir, "model-tiers-cooldown.json")));

    const afterFail = main.route({ reason: "retry", thinkingLevel: "medium" }, { modelRegistry: registry });
    assert.equal(`${afterFail.model.provider}/${afterFail.model.id}`, "anthropic/claude-opus-5-6");

    // A successful reply clears the model cooldown.
    onMessageEnd({
      message: { role: "assistant", provider: "antigravity", model: "gemini-4-neon", stopReason: "stop" },
    }, { model: { provider: "tier", id: "main" }, modelRegistry: registry });
    const recovered = main.route({ reason: "initial", thinkingLevel: "medium" }, { modelRegistry: registry });
    assert.equal(`${recovered.model.provider}/${recovered.model.id}`, "antigravity/gemini-4-neon");
  } finally {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    if (prevAgy === undefined) delete globalThis.__piWebAgySignIn;
    else globalThis.__piWebAgySignIn = prevAgy;
    fs.rmSync(agentDir, { recursive: true, force: true });
  }
});

test("RealSupervisor registers tier/* virtual models on ModelRuntime before any session exists", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-tiers-sup-"));
  const agentDir = path.join(dir, "agent");
  fs.mkdirSync(agentDir, { recursive: true });
  const prevHome = process.env.PI_WEB_HOME;
  const prevAgent = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_WEB_HOME = path.join(dir, "home");
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const supervisor = new RealSupervisor({});
    const resolved = await supervisor._resolveModel("tier/main");
    assert.equal(resolved.provider, "tier");
    assert.equal(resolved.id, "main");
    // Without any signed-in physical provider, listModels hides tier/* so the UI doesn't advertise unusable tiers.
    assert.deepEqual(await supervisor.listModels(), []);
  } finally {
    if (prevHome === undefined) delete process.env.PI_WEB_HOME;
    else process.env.PI_WEB_HOME = prevHome;
    if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgent;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
