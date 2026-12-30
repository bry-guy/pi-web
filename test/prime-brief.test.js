import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import primeBriefExtension from "../server/extensions/prime-brief.js";
import { createWorkerDms } from "../workspaced/dm.js";
import { createPrimeDmHub } from "../workspaced/prime-dm.js";
import { createPrimesLoader } from "../workspaced/primes.js";

const env = { PI_PRIME_DM_URL: "http://workspaced.test:3151/", PI_PRIME_DM_TOKEN: "tok" };
const started = opts => {
  let handler = null;
  primeBriefExtension({ on: (name, fn) => { assert.equal(name, "before_agent_start"); handler = fn; } }, { env, ...opts });
  return handler;
};
const answer = brief => async () => Response.json({ brief });

test("the loader serves briefs from nested and flat layouts, follows edits, and keeps them out of listings", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "prime-briefs-"));
  try {
    mkdirSync(path.join(dir, "labrat"));
    writeFileSync(path.join(dir, "labrat", "prime.yaml"), "name: labrat\n");
    writeFileSync(path.join(dir, "labrat", "brief.md"), "You are labrat.\n");
    writeFileSync(path.join(dir, "director__prime.yaml"), "name: director\n");
    writeFileSync(path.join(dir, "director__brief.md"), "You are the director.\n");
    writeFileSync(path.join(dir, "plain__prime.yaml"), "name: plain\n");
    let clock = 0;
    const primes = createPrimesLoader(dir, { checkMs: 100, now: () => clock, log: () => {} });
    assert.equal(primes.brief("labrat"), "You are labrat.\n");
    assert.equal(primes.brief("director"), "You are the director.\n");
    assert.equal(primes.brief("plain"), "");
    assert.equal(primes.brief("constructor"), "");
    assert.doesNotMatch(JSON.stringify(primes.get()), /You are/);
    writeFileSync(path.join(dir, "director__brief.md"), "You are the new director.\n");
    clock += 200;
    assert.equal(primes.brief("director"), "You are the new director.\n");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a prime can read only its own brief", async () => {
  const hub = createPrimeDmHub({ relayUrl: "ws://relay.test/v1/connect", relayToken: "t".repeat(32), hostName: "prime", getPrimeNames: () => ["secretary", "labrat"], deliverToPrime: async () => {}, log: () => {} });
  const app = createWorkerDms({ provider: { list: async () => [] }, lifecycle: { info: async () => null, begin() {}, end() {} }, primeDmHub: hub, primeBrief: name => `brief of ${name}` });
  assert.equal((await app.request("/v1/prime-dm/brief")).status, 401);
  const res = await app.request("/v1/prime-dm/brief", { headers: { authorization: `Bearer ${hub.tokenForPrime("labrat")}` } });
  assert.deepEqual(await res.json(), { brief: "brief of labrat" });
});

test("the brief joins the system prompt, except when the message already is the brief", async () => {
  const calls = [];
  const handler = started({ fetchImpl: async (url, init) => { calls.push([url, init.headers.authorization]); return Response.json({ brief: "You are the director.\n" }); } });
  const { systemPrompt } = await handler({ systemPrompt: "BASE", prompt: "hi" });
  assert.match(systemPrompt, /^BASE\n\n# Your standing brief[\s\S]*You are the director\.$/);
  assert.deepEqual(calls, [["http://workspaced.test:3151/v1/prime-dm/brief", "Bearer tok"]]);
  assert.equal(await handler({ systemPrompt: "BASE", prompt: "You are the director.\n\nStart now." }), undefined);
  // A message from an extension has no prompt.
  assert.match((await handler({ systemPrompt: "BASE" })).systemPrompt, /You are the director/);
});

test("an edited brief applies within a minute, and an outage keeps the last one", async () => {
  let clock = 0;
  let reply = answer("old");
  const handler = started({ now: () => clock, fetchImpl: () => reply() });
  const promptNow = async () => (await handler({ systemPrompt: "BASE", prompt: "hi" })).systemPrompt;
  assert.match(await promptNow(), /old$/);
  reply = answer("new");
  assert.match(await promptNow(), /old$/);
  clock += 60_000;
  assert.match(await promptNow(), /new$/);
  clock += 60_000;
  reply = async () => { throw new Error("offline"); };
  assert.match(await promptNow(), /new$/);
});

test("a prime that never got its brief says so and retries, and one without a brief is left alone", async () => {
  let reply = async () => new Response("no such route", { status: 404 });
  const handler = started({ fetchImpl: () => reply() });
  assert.match((await handler({ systemPrompt: "BASE", prompt: "hi" })).systemPrompt, /could not be loaded/);
  reply = answer("back");
  assert.match((await handler({ systemPrompt: "BASE", prompt: "hi" })).systemPrompt, /back$/);
  assert.equal(await started({ fetchImpl: answer("") })({ systemPrompt: "BASE", prompt: "hi" }), undefined);
});

test("workers that are not primes load nothing", () => {
  primeBriefExtension({ on: () => assert.fail("must not register") }, { env: {} });
});
