import assert from "node:assert/strict";
import { test } from "node:test";
import { chatGroups, colorsFor, machineColors, NO_PROJECT, rollupState, targetsFor, workModel } from "../public/js/sidebar-model.js";

const role = (over = {}) => ({ id: "homelab/op", project: "homelab", role: "infra/op", workspace: "homelab-op", state: "sleeping", description: "Reads.", ...over });
const state = {
  remoteMachines: [
    { device: "tau", capabilities: { spawn: true }, projects: [{ name: "homelab" }, { name: "empty" }] },
    { device: "mac", capabilities: {}, projects: [{ name: "homelab" }] },
  ],
  remoteSessions: [
    { id: "a", device: "tau", project: "homelab", title: "A", streaming: true },
    { id: "b", device: "mac", project: "homelab", title: "B", waiting: true },
    { id: "c", device: "mac", project: null, title: "C" },
  ],
  roles: [role()],
  projects: [{ id: "pp-homelab-op", workspace: "homelab-op", sessions: [{ id: "r", title: "op: pods", agentKind: "run", children: [{ id: "f", title: "fork", children: [] }] }] }],
  unread: { f: true },
};

test("a project is listed once, deduplicated, with idle projects separated and unattached sessions standalone", () => {
  const legacy = [{ id: "group:homelab", group: "homelab", name: "homelab", sessions: [
    { id: "a", pid: "p-dup", title: "Stale A", children: [] },
    { id: "old", pid: "p-old", title: "Old", children: [] },
  ] }];
  const { projects, idleProjects, standalone, machines, roles, active } = workModel(state, { legacyProjects: legacy, hidden: n => n.agentKind === "run" });
  assert.deepEqual(projects.map(p => [p.name, p.items.map(i => `${i.title}@${i.tag}`)]), [
    ["homelab", ["A@tau", "B@mac", "pods@op", "fork@op", "Old@cloud"]],
  ]);
  assert.equal(projects[0].items.at(-1).pid, "p-old");
  assert.deepEqual(idleProjects, ["empty"]);
  assert.deepEqual(machines.map(m => [m.device, m.items.map(i => `${i.title}@${i.tag}`)]), [
    ["mac", ["B@mac", "C@mac"]],
    ["tau", ["A@tau"]],
  ], "a machine lists everything running on it, sessions in a project first");
  assert.deepEqual(standalone.map(i => i.id), ["c"]);
  assert.deepEqual(roles.map(r => [r.name, r.project, r.items.map(i => i.id)]), [["op", "homelab", ["r", "f"]]]);
  assert.deepEqual(active.map(i => i.id), ["b", "f", "a"], "what needs the user comes before what is only running");
  assert.equal(rollupState([{ unread: true }, { streaming: true }]), "streaming");
  assert.equal(rollupState([{ streaming: true }, { waiting: true }]), "waiting");

  const withoutLegacy = workModel(state, { legacyProjects: legacy, includeLegacy: false, hidden: n => n.agentKind === "run" });
  assert.deepEqual(withoutLegacy.projects[0].items.map(i => i.id), ["a", "b", "r", "f"]);
});

test("workers are the roles that are awake, and a prime takes in its own project", () => {
  assert.deepEqual(workModel(state).workers, []);
  const awake = workModel({ ...state, roles: [role({ state: "running" })] });
  assert.deepEqual(awake.workers.map(w => [w.name, w.project, w.host, w.items.length]), [["op", "homelab", "cluster", 2]]);
  assert.deepEqual(awake.projects[0].items.map(i => i.id), ["a", "b", "r", "f"], "their runs stay with the project");
  const prime = workModel({ ...state, primes: [{ name: "homelab", pendingApprovals: 1 }], primeRuns: [{ run_id: "p", prime: "homelab", workflow: "triage", status: "waiting_approval" }, { run_id: "done", prime: "homelab", status: "completed" }] });
  assert.deepEqual(prime.projects, []);
  assert.deepEqual(prime.primes.map(p => [p.name, p.waiting, p.items.map(i => i.id)]), [["homelab", true, ["p", "a", "b", "r", "f"]]]);
  assert.deepEqual(prime.active.map(i => i.id).slice(0, 2), ["p", "b"]);
});

test("a project runs only on machines that can start it, and as its own roles", () => {
  assert.deepEqual(targetsFor(state, "homelab").map(t => t.id), ["machine:tau", "role:homelab/op"]);
  assert.deepEqual(targetsFor(state, NO_PROJECT).map(t => t.id), ["machine:tau"], "NO_PROJECT offers every spawn-capable machine");
  assert.deepEqual(targetsFor(state, null), []);
  assert.equal(targetsFor({ ...state, roles: [role({ state: "conflict", problem: "Wrong grant." })] }, "homelab")[1].disabled, true);
});

test("each machine keeps its own colour, whatever order the machines arrive in", () => {
  const devices = ["macbookpro", "tau", "bryan-mbp-work", "braindeck"];
  const colors = machineColors({ remoteMachines: devices.map(device => ({ device })) });
  assert.equal(new Set(colors.values()).size, 4);
  const reversed = machineColors({ remoteMachines: [...devices].reverse().map(device => ({ device })) });
  for (const device of devices) assert.equal(reversed.get(device), colors.get(device));
  assert.equal(machineColors({ remoteMachines: [...devices, "fifth"].map(device => ({ device })) }).size, 5);
  assert.equal(new Set(colorsFor([..."abcdefghijklmnop"], 8).values()).size, 16, "a second round has marks of its own");
  assert.equal(colorsFor([..."abcdefghijklmnopqrstu"], 8).size, 21, "past that they repeat");
});

test("chats group by age, and one without a date counts as new", () => {
  const now = new Date(2026, 11, 25, 15).getTime();
  const day = n => new Date(2026, 11, 25 - n, 12).toISOString();
  const groups = chatGroups([{ id: 1 }, { id: 2, activityAt: day(0) }, { id: 3, activityAt: day(6) }, { id: 4, activityAt: day(7) }], now);
  assert.deepEqual(groups.map(([name, list]) => [name, list.map(c => c.id)]), [["Today", [1, 2]], ["Last 7 days", [3]], ["Older", [4]]]);
});
