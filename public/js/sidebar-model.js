// What the sidebar's Work side lists: each project once, with its sessions from every machine and role together.
export const NO_PROJECT = "__no_project__";
export const roleName = role => role.role.split("/").pop();
/** A run is named "<role>: <task>"; where the role already shows, only the task is worth reading. */
export const runTitle = (title, role) => role && title?.startsWith(`${roleName(role)}: `) ? title.slice(roleName(role).length + 2) : title;
const flatten = nodes => (nodes || []).flatMap(n => [n, ...flatten(n.children)]);

/**
 * `legacyProjects`: projects still served by old cloud workers. `hidden(node)`: sessions the lists leave out.
 * Returns { projects: [{ name, items }], active: [item] }; sessions outside a project come last, under name null.
 */
export function workModel(s, { legacyProjects = [], streaming = () => false, hidden = () => false } = {}) {
  const byName = new Map();
  const itemsOf = name => {
    if (!byName.has(name)) byName.set(name, []);
    return byName.get(name);
  };
  const add = (project, item) => itemsOf(project).push({ ...item, project, streaming: !!item.streaming || !!streaming(item.id), unread: !!s.unread?.[item.id] });

  for (const machine of s.remoteMachines || []) for (const p of machine.projects || []) if (p?.name) itemsOf(p.name);
  for (const r of s.remoteSessions || []) {
    add(r.project || null, { id: r.id, kind: "remote", title: r.title, tag: r.device, device: r.device, cwd: r.cwd, updatedAt: r.updatedAt, streaming: r.streaming, waiting: !!(r.waiting || r.waitingDialog) });
  }
  for (const role of s.roles || []) {
    itemsOf(role.project);
    if (!role.workspace) continue;
    const name = roleName(role);
    for (const p of s.projects || []) {
      if (p.workspace !== role.workspace) continue;
      // Runs a prime started are hidden elsewhere, but a role's runs belong with its project.
      for (const n of flatten(p.sessions)) {
        if (hidden({ ...n, agentKind: null })) continue;
        add(role.project, { id: n.id, kind: "session", pid: p.id, title: runTitle(n.title, role), tag: name, branch: n.branch, updatedAt: n.activityAt || n.updatedAt });
      }
    }
  }
  for (const p of legacyProjects) for (const n of flatten(p.sessions)) {
    if (!hidden(n)) add(p.group || p.name, { id: n.id, kind: "session", pid: n.pid || p.id, title: n.title, tag: "cloud", branch: n.branch, updatedAt: n.activityAt || n.updatedAt });
  }

  const projects = [...byName].map(([name, items]) => ({ name, items }))
    .sort((a, b) => (a.name === null) - (b.name === null) || String(a.name).localeCompare(String(b.name)));
  const needsYou = item => item.waiting || item.unread;
  const active = projects.flatMap(p => p.items).filter(item => needsYou(item) || item.streaming).sort((a, b) => needsYou(b) - needsYou(a));
  return { projects, active };
}

/** Where a project (or an ad-hoc machine session via NO_PROJECT) can run. */
export function targetsFor(s, project) {
  if (!project) return [];
  if (project === NO_PROJECT) {
    return (s.remoteMachines || [])
      .filter(m => m.capabilities?.spawn)
      .map(m => ({ id: `machine:${m.device}`, kind: "machine", device: m.device, label: m.device, detail: "This machine, with its full access" }));
  }
  const machines = (s.remoteMachines || [])
    .filter(m => m.capabilities?.spawn && (m.projects || []).some(p => p.name === project))
    .map(m => ({ id: `machine:${m.device}`, kind: "machine", device: m.device, label: m.device, detail: "This machine, with its full access" }));
  const roles = (s.roles || []).filter(r => r.project === project)
    .map(r => ({ id: `role:${r.id}`, kind: "role", role: r, label: roleName(r), detail: r.problem || `Role. ${r.description || "Limited access"}`, disabled: r.state === "conflict" }));
  return [...machines, ...roles];
}

/** Chats by age, newest first: [[heading, chats]]. */
export function chatGroups(chats, now = Date.now()) {
  const today = new Date(now).setHours(0, 0, 0, 0);
  const groups = [["Today", []], ["Last 7 days", []], ["Older", []]];
  for (const chat of chats) {
    // One without a date was just made here.
    const at = Date.parse(chat.activityAt || chat.updatedAt || "") || now;
    groups[at >= today ? 0 : at >= today - 6 * 86_400_000 ? 1 : 2][1].push(chat);
  }
  return groups.filter(([, list]) => list.length);
}
