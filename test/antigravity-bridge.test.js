import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { isAntigravityBridgeSource } from "../server/pi-configuration.js";
import { RealSupervisor, entriesToRecords } from "../server/supervisor/real.js";

function fakePackage(dir, name, source) {
  fs.mkdirSync(path.join(dir, "extensions"), { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, type: "module", pi: { extensions: ["./extensions"] } }));
  fs.writeFileSync(path.join(dir, "extensions", "index.js"), source);
}

test("package sources name the bridge", () => {
  for (const source of ["npm:@estebanforge/pi-antigravity-bridge@1.16.0", "npm:@estebanforge/pi-antigravity-bridge", "git:github.com/EstebanForge/pi-antigravity-bridge@v1", "git:github.com/bry-guy/pi-antigravity-bridge@8a83a4ea65b12d17a76f9b08d7ec34b41ca8bb55", "/opt/pi-antigravity-bridge"]) {
    assert.equal(isAntigravityBridgeSource(source), true, source);
  }
  for (const source of ["npm:pi-antigravity@0.15.0", "npm:pi-antigravity", "git:github.com/x/pi-antigravity.git"]) {
    assert.equal(isAntigravityBridgeSource(source), false, source);
  }
});

test("with the bridge among the packages, its antigravity provider registers and its models resolve before any session", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "piweb-agy-bridge-"));
  try {
    const bridge = path.join(tmp, "pkgs", "pi-antigravity-bridge");
    const provider = (id, extra) => `export default function (pi) {
      pi.registerProvider("antigravity", { name: ${JSON.stringify(id)}, baseUrl: "agy-bridge://antigravity", apiKey: "not-used", api: "agy-bridge",
        models: ${JSON.stringify(extra)}.map(id => ({ id, name: id, reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 100 })),
        streamSimple: () => { throw new Error("not in tests"); } });
    }`;
    fakePackage(bridge, "@estebanforge/pi-antigravity-bridge", provider("Antigravity (agy)", ["gemini-3-8-flash", "gemini-3-1-pro"]));
    const cwd = path.join(tmp, "work");
    fs.mkdirSync(cwd);
    const script = `
      import { EventHub } from './server/events.js';
      import { RealSupervisor } from './server/supervisor/real.js';
      const supervisor = new RealSupervisor(new EventHub());
      const ids = models => models.filter(m => m.provider === "antigravity").map(m => m.id).sort();
      const before = ids(await supervisor.listModels());
      const resolved = await supervisor._resolveModel("antigravity/gemini-3-8-flash");
      const { id } = await supervisor.createSession({ cwd: ${JSON.stringify(cwd)} });
      await supervisor._attachById(id);
      const after = ids(await supervisor.listModels());
      const loaded = supervisor.piConfiguration.runtime;
      const extensions = loaded.extensions.map(e => e.path.split("/").slice(-3).join("/"));
      console.log(JSON.stringify({ before, resolved: { provider: resolved.provider, id: resolved.id, api: resolved.api }, after, extensions, errors: loaded.errors }));
      process.exit(0);
    `;
    const output = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: path.resolve("."),
      env: { ...process.env, PI_WEB_HOME: path.join(tmp, "web"), PI_CODING_AGENT_DIR: path.join(tmp, "pi"), PI_WEB_PACKAGES: JSON.stringify([bridge]), PI_OFFLINE: "1" },
      encoding: "utf8",
      timeout: 60_000,
    });
    const result = JSON.parse(output.trim().split("\n").at(-1));
    assert.deepEqual(result.before, ["antigravity/gemini-3-1-pro", "antigravity/gemini-3-8-flash"]);
    assert.deepEqual(result.resolved, { provider: "antigravity", id: "gemini-3-8-flash", api: "agy-bridge" });
    assert.deepEqual(result.after, result.before);
    assert.deepEqual(result.errors, []);
    assert.ok(result.extensions.includes("server/extensions/agy-sign-in.js"), result.extensions.join(", "));
    assert.ok(result.extensions.includes("pi-antigravity-bridge/extensions/index.js"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("a stale antigravity OAuth entry in auth.json does not hide bridge models", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "piweb-agy-stale-auth-"));
  try {
    const bridge = path.join(tmp, "pkgs", "pi-antigravity-bridge");
    fakePackage(bridge, "@estebanforge/pi-antigravity-bridge", `export default function (pi) {
      pi.registerProvider("antigravity", { name: "Antigravity (agy)", baseUrl: "agy-bridge://antigravity", apiKey: "not-used", api: "agy-bridge",
        models: ["gemini-4-neon", "gemini-4-carbon"].map(id => ({ id, name: id, reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 100 })),
        streamSimple: () => { throw new Error("not in tests"); } });
    }`);
    const agentDir = path.join(tmp, "pi");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(path.join(agentDir, "auth.json"), JSON.stringify({
      antigravity: { type: "oauth", access: "stale", refresh: "stale", expires: 1 },
      anthropic: { type: "oauth", access: "keep", refresh: "keep", expires: 9999999999999 },
    }));
    const script = `
      import fs from 'node:fs';
      import { EventHub } from './server/events.js';
      import { RealSupervisor } from './server/supervisor/real.js';
      const supervisor = new RealSupervisor(new EventHub());
      supervisor._checkAgyAuth = async () => ({ installed: true, signedIn: true, account: "user@example.com" });
      const models = (await supervisor.listModels()).filter(m => m.provider === "antigravity").map(m => m.id).sort();
      const provider = (await supervisor.listProviders()).find(p => p.id === "antigravity");
      const authKeys = Object.keys(JSON.parse(fs.readFileSync(process.env.PI_CODING_AGENT_DIR + "/auth.json", "utf8"))).sort();
      console.log(JSON.stringify({ models, availableModels: provider?.availableModels, configured: provider?.configured, authKeys }));
      process.exit(0);
    `;
    const output = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: path.resolve("."),
      env: { ...process.env, PI_WEB_HOME: path.join(tmp, "web"), PI_CODING_AGENT_DIR: agentDir, PI_WEB_PACKAGES: JSON.stringify([bridge]), PI_OFFLINE: "1" },
      encoding: "utf8",
      timeout: 60_000,
    });
    const result = JSON.parse(output.trim().split("\n").at(-1));
    assert.deepEqual(result.models, ["antigravity/gemini-4-carbon", "antigravity/gemini-4-neon"]);
    assert.equal(result.availableModels, 2);
    assert.equal(result.configured, true);
    assert.deepEqual(result.authKeys, ["anthropic"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

const nativeEntries = [
  { type: "custom", id: "n1", parentId: "a1", timestamp: "2026-01-01T00:00:01.000Z", customType: "agy-native-event", data: { name: "Edit", status: "completed", path: "/w/a.js", diff: "-old\n+new", output: "edited" } },
  { type: "custom", id: "n2", parentId: "n1", timestamp: "2026-01-01T00:00:02.000Z", customType: "agy-native-event", data: { name: "Run", status: "failed", command: "npm test\n--watch", diff: "x", output: "1 failing" } },
];

test("agy's native tool steps show as read-only tool cards in history", () => {
  const records = entriesToRecords([{ type: "message", id: "u1", parentId: null, message: { role: "user", content: "go" } }, ...nativeEntries]);
  assert.deepEqual(records.slice(1), [
    { id: "n1", role: "tool", tool: "Edit", arg: "/w/a.js", meta: "", out: "-old\n+new", at: Date.parse("2026-01-01T00:00:01.000Z") },
    { id: "n2", role: "tool", tool: "Run", arg: "npm test", meta: "error", out: "1 failing", at: Date.parse("2026-01-01T00:00:02.000Z") },
  ]);
});

test("agy's native tool steps stream as finished tool cards", () => {
  const events = [];
  const supervisor = new RealSupervisor({ emit: (id, type, data) => events.push({ type, data }) });
  const st = { liveRecords: new Map(), pendingMessages: [] };
  for (const entry of nativeEntries) supervisor._onEvent("s", st, { type: "entry_appended", entry });
  assert.deepEqual(events, [
    { type: "tool_start", data: { toolId: "n1", name: "Edit", argsSummary: "/w/a.js" } },
    { type: "tool_end", data: { toolId: "n1", ok: true, output: "-old\n+new", meta: "" } },
    { type: "tool_start", data: { toolId: "n2", name: "Run", argsSummary: "npm test" } },
    { type: "tool_end", data: { toolId: "n2", ok: false, output: "1 failing", meta: "error" } },
  ]);
  assert.equal(st.liveRecords.get("n2").meta, "error");
});

const pollEntries = [
  { type: "custom", id: "p1", parentId: "a1", timestamp: "2026-01-01T00:00:05.000Z", customType: "agy-poll-run", data: { target: "bash", count: 4, state: "done", firstAt: "2026-01-01T00:00:01.000Z", lastAt: "2026-01-01T00:00:02.500Z" } },
  { type: "custom", id: "p2", parentId: "p1", timestamp: "2026-01-01T00:00:06.000Z", customType: "agy-poll-run", data: { target: "subagent", count: 2, state: "failed", firstAt: "2026-01-01T00:00:05.100Z", lastAt: "2026-01-01T00:00:05.450Z" } },
  { type: "custom", id: "p3", parentId: "p2", timestamp: "2026-01-01T00:00:07.000Z", customType: "agy-poll-run", data: { count: 1, state: "running" } },
];

test("agy poll runs and query/output native events map to tool records in history", () => {
  const extraNative = [
    { type: "custom", id: "n3", parentId: "p3", timestamp: "2026-01-01T00:00:08.000Z", customType: "agy-native-event", data: { name: "search_web", status: "completed", query: "pi-web steps\nmore", output: "results" } },
    { type: "custom", id: "n4", parentId: "n3", timestamp: "2026-01-01T00:00:09.000Z", customType: "agy-native-event", data: { name: "read_file", status: "completed", output: "Showing binary file of type image/png\nextra" } },
  ];
  const records = entriesToRecords([{ type: "message", id: "u1", parentId: null, message: { role: "user", content: "go" } }, ...pollEntries, ...extraNative]);
  assert.deepEqual(records.slice(1), [
    { id: "p1", role: "tool", tool: "bridge_poll_result", arg: "Poll bash (x4)", meta: "1.5s", out: "4 polls · 2026-01-01T00:00:01.000Z → 2026-01-01T00:00:02.500Z", at: Date.parse("2026-01-01T00:00:05.000Z") },
    { id: "p2", role: "tool", tool: "bridge_poll_result", arg: "Poll subagent (x2, failed)", meta: "error · 350ms", out: "2 polls · 2026-01-01T00:00:05.100Z → 2026-01-01T00:00:05.450Z", at: Date.parse("2026-01-01T00:00:06.000Z") },
    { id: "p3", role: "tool", tool: "bridge_poll_result", arg: "Poll bridge call (x1)", meta: "", out: "1 poll", at: Date.parse("2026-01-01T00:00:07.000Z") },
    { id: "n3", role: "tool", tool: "search_web", arg: "pi-web steps", meta: "", out: "results", at: Date.parse("2026-01-01T00:00:08.000Z") },
    { id: "n4", role: "tool", tool: "read_file", arg: "Showing binary file of type image/png", meta: "", out: "Showing binary file of type image/png\nextra", at: Date.parse("2026-01-01T00:00:09.000Z") },
  ]);
});

test("agy poll runs stream with ok matching failure state even when duration meta is present", () => {
  const events = [];
  const supervisor = new RealSupervisor({ emit: (id, type, data) => events.push({ type, data }) });
  const st = { liveRecords: new Map(), pendingMessages: [] };
  for (const entry of pollEntries.slice(0, 2)) supervisor._onEvent("s", st, { type: "entry_appended", entry });
  assert.deepEqual(events, [
    { type: "tool_start", data: { toolId: "p1", name: "bridge_poll_result", argsSummary: "Poll bash (x4)" } },
    { type: "tool_end", data: { toolId: "p1", ok: true, output: "4 polls · 2026-01-01T00:00:01.000Z → 2026-01-01T00:00:02.500Z", meta: "1.5s" } },
    { type: "tool_start", data: { toolId: "p2", name: "bridge_poll_result", argsSummary: "Poll subagent (x2, failed)" } },
    { type: "tool_end", data: { toolId: "p2", ok: false, output: "2 polls · 2026-01-01T00:00:05.100Z → 2026-01-01T00:00:05.450Z", meta: "error · 350ms" } },
  ]);
});
