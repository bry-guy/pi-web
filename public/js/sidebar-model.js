export const NO_PROJECT = "__no_project__";
export const roleName = role => role.role.split("/").pop();
export const runTitle = (title, role) => role && title?.startsWith(`${roleName(role)}: `) ? title.slice(roleName(role).length + 2) : title;
const flatten = nodes => (nodes || []).flatMap(n => [n, ...flatten(n.children)]);

export const itemState = item => (item?.waiting ? "waiting" : item?.streaming ? "streaming" : item?.unread ? "unread" : "");

export function rollupState(items = []) {
  let state = "";
  for (const item of items) {
    const s = itemState(item);
    if (s === "waiting") return "waiting";
    if (s === "streaming") state = "streaming";
    else if (s === "unread" && !state) state = "unread";
  }
  return state;
}

export function workModel(s, { legacyProjects = [], includeLegacy = true, streaming = () => false, hidden = () => false } = {}) {
  const byProject = new Map();
  const knownProjects = new Set();
  const byMachine = new Map();
  const allMachineCount = new Map();
  const seenIds = new Set();

  const itemsOfProject = name => {
    knownProjects.add(name);
    if (!byProject.has(name)) byProject.set(name, []);
    return byProject.get(name);
  };

  const machineOf = (device, seed = null) => {
    if (!byMachine.has(device)) {
      byMachine.set(device, {
        device,
        online: seed ? seed.online !== false : false,
        capabilities: seed?.capabilities || {},
        projects: seed?.projects || [],
        items: [],
        allCount: 0,
      });
    } else if (seed) {
      const m = byMachine.get(device);
      m.online = seed.online !== false;
      m.capabilities = seed.capabilities || m.capabilities;
      m.projects = seed.projects || m.projects;
    }
    return byMachine.get(device);
  };

  const enrich = (project, item) => ({
    ...item,
    project,
    streaming: !!item.streaming || !!streaming(item.id),
    unread: !!s.unread?.[item.id],
  });

  for (const machine of s.remoteMachines || []) {
    if (machine?.device) machineOf(machine.device, machine);
    for (const p of machine.projects || []) if (p?.name) knownProjects.add(p.name);
  }
  for (const role of s.roles || []) if (role?.project) knownProjects.add(role.project);
  for (const pp of s.piProjects || []) if (pp?.name) knownProjects.add(pp.name);

  for (const r of s.remoteSessions || []) {
    if (!r?.id || seenIds.has(r.id)) continue;
    seenIds.add(r.id);
    if (r.device) allMachineCount.set(r.device, (allMachineCount.get(r.device) || 0) + 1);
    const entry = enrich(r.project || null, {
      id: r.id,
      kind: "remote",
      title: r.title,
      tag: r.device,
      device: r.device,
      cwd: r.cwd,
      updatedAt: r.updatedAt,
      streaming: r.streaming,
      waiting: !!(r.waiting || r.waitingDialog),
    });
    if (r.project) {
      itemsOfProject(r.project).push(entry);
    } else if (r.device) {
      machineOf(r.device).items.push(entry);
    }
  }

  for (const role of s.roles || []) {
    if (!role.workspace) continue;
    const name = roleName(role);
    for (const p of s.projects || []) {
      if (p.workspace !== role.workspace) continue;
      for (const n of flatten(p.sessions)) {
        if (hidden({ ...n, agentKind: null }) || seenIds.has(n.id)) continue;
        seenIds.add(n.id);
        itemsOfProject(role.project).push(enrich(role.project, {
          id: n.id,
          kind: "session",
          pid: p.id,
          title: runTitle(n.title, role),
          tag: name,
          branch: n.branch,
          updatedAt: n.activityAt || n.updatedAt,
        }));
      }
    }
  }

  for (const p of legacyProjects) {
    const projectName = p.group || p.name;
    if (projectName) knownProjects.add(projectName);
    if (!includeLegacy) continue;
    for (const n of flatten(p.sessions)) {
      if (hidden(n) || seenIds.has(n.id)) continue;
      seenIds.add(n.id);
      itemsOfProject(projectName).push(enrich(projectName, {
        id: n.id,
        kind: "session",
        pid: n.pid || p.id,
        title: n.title,
        tag: "cloud",
        branch: n.branch,
        updatedAt: n.activityAt || n.updatedAt,
      }));
    }
  }

  const projects = [...byProject]
    .filter(([, items]) => items.length > 0)
    .map(([name, items]) => ({ name, items }))
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));

  const activeNames = new Set(projects.map(p => p.name));
  const idleProjects = [...knownProjects]
    .filter(name => !activeNames.has(name))
    .sort((a, b) => a.localeCompare(b));

  const machines = [...byMachine.values()]
    .map(m => ({ ...m, allCount: allMachineCount.get(m.device) || m.items.length }))
    .sort((a, b) => Number(b.online) - Number(a.online) || a.device.localeCompare(b.device));

  const allItems = [...projects.flatMap(p => p.items), ...machines.flatMap(m => m.items)];
  const needsYou = item => item.waiting || item.unread;
  const active = allItems.filter(item => needsYou(item) || item.streaming).sort((a, b) => needsYou(b) - needsYou(a));

  return { projects, idleProjects, machines, active };
}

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

export function chatGroups(chats, now = Date.now()) {
  const today = new Date(now).setHours(0, 0, 0, 0);
  const groups = [["Today", []], ["Last 7 days", []], ["Older", []]];
  for (const chat of chats) {
    const at = Date.parse(chat.activityAt || chat.updatedAt || "") || now;
    groups[at >= today ? 0 : at >= today - 6 * 86_400_000 ? 1 : 2][1].push(chat);
  }
  return groups.filter(([, list]) => list.length);
}
