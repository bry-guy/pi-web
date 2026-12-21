import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import YAML from "yaml";
import {
  createAgentGrantsLoader,
  loadAgentGrantsDir,
  mergeAgentGrants,
  normalizePermission,
  pinPermission,
} from "../workspaced/agent-grants.js";
import { parseGrants } from "../workspaced/grants.js";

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
web:
  egress:
    - host: castaway-web.castaway.svc.cluster.local
      port: 8080
      protocol: rest
      access: read-only
      binaries:
        - /usr/local/bin/node
        - /usr/bin/curl
  environment:
    CASTAWAY_API_URL: http://castaway-web.castaway.svc.cluster.local:8080
mac:
  egress:
    - host: host.openshell.internal
      port: 8080
      protocol: rest
      access: read-only
`;

const CASTAWAY_REPO_YAML = `
name: castaway-repo-read
mac:
  mounts:
    - source: /Users/Shared/openshell-work/castaway
      target: /workspace/castaway
      access: read-only
web:
  noop: true
`;

test("loadAgentGrantsDir compiles nested and flat ConfigMap layouts with verified SHA-256 pins", (t) => {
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

  // Nested layout (git repo style)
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
  assert.deepEqual(gNested["castaway-operator"].egress, [
    {
      host: "castaway-web.castaway.svc.cluster.local",
      port: 8080,
      access: "read-only",
      binaries: ["/usr/bin/curl", "/usr/local/bin/node"],
    },
  ]);
  assert.equal(gNested["castaway-operator"].environment.CASTAWAY_API_URL, "http://castaway-web.castaway.svc.cluster.local:8080");
  assert.deepEqual(gNested["castaway-operator"].packages, ["npm:@gotgenes/pi-anthropic-auth@3.4.4"]);

  // Flat Kubernetes ConfigMap layout ("__" keys)
  const flat = makeTempDir(t);
  writeFileSync(path.join(flat, "permissions__castaway-api-read.yaml"), CASTAWAY_API_YAML);
  writeFileSync(path.join(flat, "permissions__castaway-repo-read.yaml"), CASTAWAY_REPO_YAML);
  writeFileSync(path.join(flat, "grants.json"), grantsJson);
  const gFlat = loadAgentGrantsDir(flat);
  assert.deepEqual(gFlat, gNested);
});

test("loadAgentGrantsDir fails closed on digest mismatch, unknown permission, or mac-only permission", (t) => {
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

  // Unknown permission
  const fakePin = `does-not-exist@${"a".repeat(64)}`;
  writeFileSync(
    path.join(dir, "grants.json"),
    JSON.stringify({
      version: 2,
      projects: { castaway: { roles: { "castaway/castaway-operator": { permissions: [fakePin] } } } },
    }),
  );
  assert.throws(() => loadAgentGrantsDir(dir), /unknown permission/);

  // Mac-only permission fails closed on web
  const macOnlyYaml = "name: local-only\nmac:\n  mounts:\n    - source: /Users/Shared/x\n      target: /workspace/x\n      access: read-only\n";
  writeFileSync(path.join(dir, "permissions", "local-only.yaml"), macOnlyYaml);
  const macPin = pinPermission(normalizePermission(YAML.parse(macOnlyYaml), "local-only"));
  writeFileSync(
    path.join(dir, "grants.json"),
    JSON.stringify({
      version: 2,
      projects: { castaway: { roles: { "castaway/castaway-operator": { permissions: [macPin] } } } },
    }),
  );
  assert.throws(() => loadAgentGrantsDir(dir), /defined for "mac" only/);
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

  // Legacy static grant with a different name for the same (project, role) loses the migrated repo entry.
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
