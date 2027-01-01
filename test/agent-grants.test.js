import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import YAML from "yaml";
import {
  compilePinnedPermissions,
  createAgentGrantsLoader,
  formatPrimeAuthorityMeta,
  loadAgentGrantsDir,
  loadClusterServiceUrls,
  matchesAuthorityTarget,
  matchPrimeAuthorities,
  mergeAgentGrants,
  normalizePermission,
  pinPermission,
} from "../workspaced/agent-grants.js";
import { parseGrants } from "../workspaced/grants.js";
import { sandboxPolicy } from "../workspaced/openshell.js";
import { parsePrimeSpec } from "../workspaced/primes.js";

function makeTempDir(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-web-agent-grants-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const CASTAWAY_API_YAML = `
name: castaway-api-read
description: Read-only access to castaway-web service API
providers:
  - castaway-api
`;

const CASTAWAY_REPO_YAML = `
name: castaway-repo-read
description: Read-only access to public bry-guy/castaway repository
egress:
  - host: github.com
    port: 443
    protocol: rest
    rules:
      - method: GET
        path: /bry-guy/castaway.git/**
      - method: POST
        path: /bry-guy/castaway.git/git-upload-pack
    binaries:
      - /usr/bin/git
      - /usr/local/bin/node
  - host: api.github.com
    port: 443
    protocol: rest
    access: read-only
    binaries:
      - /usr/bin/curl
      - /usr/local/bin/node
environment:
  CASTAWAY_REPO: bry-guy/castaway
`;

test("loadAgentGrantsDir compiles nested and flat ConfigMap layouts with verified SHA-256 pins, L7 rules, and cluster service URLs", (t) => {
  const apiPin = pinPermission(normalizePermission(YAML.parse(CASTAWAY_API_YAML), "castaway-api-read"));
  const repoPin = pinPermission(normalizePermission(YAML.parse(CASTAWAY_REPO_YAML), "castaway-repo-read"));
  const grantsJson = JSON.stringify({
    version: 2,
    projects: {
      castaway: {
        roles: {
          "castaway/castaway-operator": {
            permissions: [repoPin, apiPin],
            web: {
              grantName: "castaway-operator",
              packages: ["npm:@gotgenes/pi-anthropic-auth@3.4.4"],
            },
            description: "Castaway read-only operator",
          },
        },
      },
    },
  });

  const nested = makeTempDir(t);
  mkdirSync(path.join(nested, "permissions"), { recursive: true });
  writeFileSync(path.join(nested, "permissions", "castaway-api-read.yaml"), CASTAWAY_API_YAML);
  writeFileSync(path.join(nested, "permissions", "castaway-repo-read.yaml"), CASTAWAY_REPO_YAML);
  writeFileSync(path.join(nested, "grants.json"), grantsJson);

  const gNested = loadAgentGrantsDir(nested);
  assert.ok(gNested["castaway-operator"]);
  assert.equal(gNested["castaway-operator"].role, "castaway/castaway-operator");
  assert.equal(gNested["castaway-operator"].provider, "openshell");
  assert.deepEqual(gNested["castaway-operator"].repos, ["project:castaway-castaway-operator"]);
  assert.deepEqual(gNested["castaway-operator"].providers, ["castaway-api"]);
  assert.equal(gNested["castaway-operator"].environment.CASTAWAY_API_URL, "http://castaway-web.castaway.svc.cluster.local:8080");
  assert.equal(gNested["castaway-operator"].environment.CASTAWAY_REPO, "bry-guy/castaway");
  assert.deepEqual(gNested["castaway-operator"].packages, ["npm:@gotgenes/pi-anthropic-auth@3.4.4"]);

  const pol = sandboxPolicy(gNested["castaway-operator"]);
  assert.deepEqual(pol.network_policies["egress-1"].endpoints[0].rules, [
    { allow: { method: "GET", path: "/bry-guy/castaway.git/**" } },
    { allow: { method: "POST", path: "/bry-guy/castaway.git/git-upload-pack" } },
  ]);
  assert.equal(pol.network_policies["egress-1"].endpoints[0].access, undefined);
  assert.equal(pol.network_policies["egress-2"].endpoints[0].access, "read-only");

  const flat = makeTempDir(t);
  writeFileSync(path.join(flat, "permissions__castaway-api-read.yaml"), CASTAWAY_API_YAML);
  writeFileSync(path.join(flat, "permissions__castaway-repo-read.yaml"), CASTAWAY_REPO_YAML);
  writeFileSync(path.join(flat, "grants.json"), grantsJson);
  const gFlat = loadAgentGrantsDir(flat);
  assert.deepEqual(gFlat, gNested);

  const customUrls = loadClusterServiceUrls({
    WORKSPACED_SERVICE_URLS: JSON.stringify({ "castaway-api": { CASTAWAY_API_URL: "http://custom:8080" } }),
  });
  const gCustom = loadAgentGrantsDir(nested, { serviceUrls: customUrls });
  assert.equal(gCustom["castaway-operator"].environment.CASTAWAY_API_URL, "http://custom:8080");
});

test("loadAgentGrantsDir fails closed on digest mismatch, unknown permission, mac/web blocks, or host mounts", (t) => {
  const dir = makeTempDir(t);
  mkdirSync(path.join(dir, "permissions"), { recursive: true });
  writeFileSync(path.join(dir, "permissions", "castaway-api-read.yaml"), CASTAWAY_API_YAML);
  const badPin = `castaway-api-read@${"0".repeat(64)}`;
  writeFileSync(
    path.join(dir, "grants.json"),
    JSON.stringify({
      version: 2,
      projects: { castaway: { roles: { "castaway/castaway-operator": { permissions: [badPin] } } } },
    }),
  );
  assert.throws(() => loadAgentGrantsDir(dir), /pin mismatch/);

  const fakePin = `does-not-exist@${"a".repeat(64)}`;
  writeFileSync(
    path.join(dir, "grants.json"),
    JSON.stringify({
      version: 2,
      projects: { castaway: { roles: { "castaway/castaway-operator": { permissions: [fakePin] } } } },
    }),
  );
  assert.throws(() => loadAgentGrantsDir(dir), /unknown permission/);

  assert.throws(() => normalizePermission({ name: "bad", mac: { providers: ["a"] } }, "bad"), /mac\/web/);
  assert.throws(() => normalizePermission({ name: "bad", web: { providers: ["a"] } }, "bad"), /mac\/web/);
  assert.throws(
    () => normalizePermission({ name: "bad", mounts: [{ source: "/a", target: "/b" }] }, "bad"),
    /bind mounts/,
  );
});

test("createAgentGrantsLoader reloads on file change and mergeAgentGrants supersedes legacy static role grants cleanly", (t) => {
  const dir = makeTempDir(t);
  let nowMs = 1000;
  const loader = createAgentGrantsLoader(dir, { checkMs: 100, now: () => nowMs, log: () => {} });
  assert.deepEqual(loader.get().grants, {});

  const apiPin = pinPermission(normalizePermission(YAML.parse(CASTAWAY_API_YAML), "castaway-api-read"));
  writeFileSync(path.join(dir, "permissions__castaway-api-read.yaml"), CASTAWAY_API_YAML);
  writeFileSync(
    path.join(dir, "grants.json"),
    JSON.stringify({
      version: 2,
      projects: {
        castaway: {
          roles: {
            "castaway/castaway-operator": {
              permissions: [apiPin],
              web: { grantName: "castaway-op-v2" },
            },
          },
        },
      },
    }),
  );
  nowMs += 200;
  const loaded = loader.get();
  assert.equal(loaded.error, null);
  assert.ok(loaded.grants["castaway-op-v2"]);

  const legacy = parseGrants(
    JSON.stringify({
      default: { anyProject: true },
      "legacy-op": {
        repos: ["project:castaway-legacy-op", "project:other-legacy-op"],
        role: "castaway/castaway-operator",
        provider: "openshell",
      },
    }),
  );
  const merged = mergeAgentGrants(legacy, loaded.grants, { log: () => {} });
  assert.ok(merged.default);
  assert.ok(merged["castaway-op-v2"]);
  assert.deepEqual(merged["legacy-op"].repos, ["project:other-legacy-op"]);
});

test("composable authority permissions normalize, match targets strictly, compose without scope bleed, block roles, and attach to primes with zero OpenShell surface", (t) => {
  const dir = makeTempDir(t);
  const delegateYaml = `
name: authority-delegate
description: Scoped delegate
authority:
  actions:
    - assign_work
    - approve_decision
    - approve_merge
  targets:
    - "tau/pi:*"
    - "mac/pi:*"
  note: "Routine approvals within Bryan's known intent."
`;
  const bunkerYaml = `
name: bunker-director-swarm
authority:
  actions:
    - assign_work
    - approve_decision
    - approve_merge
    - approve_publish
  targets:
    - "mac/pi:bunker-swarm"
  repos:
    - "bry-guy/bunker"
  note: "Scoped strictly to bry-guy/bunker iteration."
`;
  const delDef = normalizePermission(YAML.parse(delegateYaml), "authority-delegate");
  const bunkerDef = normalizePermission(YAML.parse(bunkerYaml), "bunker-director-swarm");
  const delPin = pinPermission(delDef);
  const bunkerPin = pinPermission(bunkerDef);
  const catalog = new Map([
    [delDef.name, delDef],
    [bunkerDef.name, bunkerDef],
  ]);

  assert.throws(
    () => compilePinnedPermissions([delPin], catalog, { label: "role test" }),
    /roles may not pin authority permission "authority-delegate"/,
  );

  writeFileSync(path.join(dir, "permissions__authority-delegate.yaml"), delegateYaml);
  writeFileSync(
    path.join(dir, "grants.json"),
    JSON.stringify({
      version: 2,
      projects: { homelab: { roles: { "infra/infra-proposer": { permissions: [delPin] } } } },
    }),
  );
  assert.throws(() => loadAgentGrantsDir(dir), /roles may not pin authority permission/);

  const parsedPrime = parsePrimeSpec(
    "bunker-director",
    { primeYamlText: YAML.stringify({ name: "bunker-director", permissions: [bunkerPin] }) },
    { permissionCatalog: catalog },
  );
  assert.equal(parsedPrime.prime.authorities.length, 1);
  assert.deepEqual(parsedPrime.prime.authorities[0].actions, [
    "approve_decision",
    "approve_merge",
    "approve_publish",
    "assign_work",
  ]);
  assert.deepEqual(parsedPrime.prime.authorities[0].repos, ["bry-guy/bunker"]);
  assert.equal(parsedPrime.prime.authorities[0].grant, `bunker-director-swarm@${bunkerPin.split("@")[1].slice(0, 12)}`);
  assert.deepEqual(parsedPrime.grant.providers, []);
  assert.deepEqual(parsedPrime.grant.egress, []);
  assert.equal(parsedPrime.grant.authorities, undefined);

  assert.equal(matchesAuthorityTarget("mac/pi:bunker-swarm", "mac/pi:bunker-swarm"), true);
  assert.equal(matchesAuthorityTarget("mac/pi:bunker-swarm", "MAC/pi:Bunker-Swarm"), true);
  assert.equal(matchesAuthorityTarget("mac/pi:bunker-swarm", "mac/pi:bunker-swarm-a1b2c3d4"), true);
  assert.equal(matchesAuthorityTarget("mac/pi:bunker-swarm", "mac/pi:swarm"), false);
  assert.equal(matchesAuthorityTarget("mac/pi:bunker-swarm", "mac/pi:bunker-swarm-frontend"), false);
  assert.equal(matchesAuthorityTarget("mac/pi:bunker-swarm", "mac/cc:bunker-swarm"), false);
  assert.equal(matchesAuthorityTarget("mac/pi:*", "mac/pi:pi-web-polish"), true);
  assert.equal(matchesAuthorityTarget("mac/pi:*", "mac/cc:claude"), false);
  assert.equal(matchesAuthorityTarget("mac/pi:*", "tau/pi:homelab"), false);

  const compiledBoth = compilePinnedPermissions([bunkerPin, delPin], catalog, { label: "prime both", allowAuthority: true });
  const bothMatches = matchPrimeAuthorities(compiledBoth.authorities, "mac/pi:bunker-swarm");
  assert.deepEqual(bothMatches.map((m) => m.name), ["authority-delegate", "bunker-director-swarm"]);
  const composedMeta = formatPrimeAuthorityMeta(bothMatches);
  assert.deepEqual(Object.keys(composedMeta), ["grant.1", "grant.2"]);
  assert.match(composedMeta["grant.1"], /^authority-delegate@[a-f0-9]{12} \| actions=approve_decision,approve_merge,assign_work \| scope=general/);
  assert.match(composedMeta["grant.2"], /^bunker-director-swarm@[a-f0-9]{12} \| actions=approve_decision,approve_merge,approve_publish,assign_work \| repos=bry-guy\/bunker/);
  assert.deepEqual(matchPrimeAuthorities(compiledBoth.authorities, "worker:labrat"), []);
  assert.equal(formatPrimeAuthorityMeta([]), undefined);

  const overLimitPins = [];
  const bigCatalog = new Map();
  for (let i = 0; i < 7; i++) {
    const def = normalizePermission(
      { name: `auth-${i}`, authority: { actions: ["assign_work"], targets: ["mac/pi:*"] } },
      `auth-${i}`,
    );
    bigCatalog.set(def.name, def);
    overLimitPins.push(pinPermission(def));
  }
  assert.throws(
    () => compilePinnedPermissions(overLimitPins, bigCatalog, { label: "over-limit", allowAuthority: true }),
    /may pin at most 6 authority permissions/,
  );

  assert.throws(
    () => normalizePermission({ name: "bad-deploy", authority: { actions: ["approve_deploy"], targets: ["mac/pi:*"], repos: ["bry-guy/bunker"] } }, "bad-deploy"),
    /unsupported authority action/,
  );
  assert.throws(
    () => normalizePermission({ name: "bad-publish", authority: { actions: ["approve_publish"], targets: ["mac/pi:bunker-swarm"] } }, "bad-publish"),
    /requires non-empty repos scope/,
  );
});
