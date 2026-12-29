export const NO_PROJECT = "__no_project__";
export const roleName = role => role.role.split("/").pop();
export const runTitle = (title, role) => role && title?.startsWith(`${roleName(role)}: `) ? title.slice(roleName(role).length + 2) : title;
const flatten = nodes => (nodes || []).flatMap(n => [n, ...flatten(n.children)]);

/** Every run a role has kept, newest first; `closed` ones are off the sidebar. */
export function roleRuns(s, role) {
  if (!role?.workspace) return [];
  const run = (p, n, closed) => ({ id: n.id, pid: p.id, title: runTitle(n.title, role) || "Run", closed, updatedAt: n.activityAt || n.updatedAt || "" });
  return (s.projects || []).filter(p => p.workspace === role.workspace)
    .flatMap(p => [...flatten(p.sessions).map(n => run(p, n, false)), ...(p.closed || []).map(n => run(p, n, true))])
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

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

/** Where workspaced runs its workers and primes: the homelab Kubernetes cluster. It is a place, not a pi-sync machine. */
export const CLUSTER = "cluster";
const AWAKE = new Set(["running", "starting"]);

export function primeProjectOf(s, name) {
  if (!name) return null;
  return (s.projects || []).find(p => p.id === `pp-${name}` || p.group === name || p.name === name || p.workspace === name) || null;
}

/**
 * Splits a prime's sessions into its single persistent `conversation` session (if created)
 * and all other ephemeral/finished runs & worker-call sessions (shown only inside the prime's header info modal).
 */
export function primeSessionsOf(s, name) {
  const projects = (s.projects || []).filter(p => p.id === `pp-${name}` || p.group === name || p.name === name || p.workspace === name);
  let conversation = null;
  const ephemeral = [];
  const seen = new Set();
  for (const p of projects) {
    for (const n of flatten(p.sessions)) {
      if (!n?.id || seen.has(n.id)) continue;
      seen.add(n.id);
      if (n.agentKind === "conversation" && !conversation) {
        conversation = { id: n.id, pid: p.id, title: n.title || name, updatedAt: n.activityAt || n.updatedAt || "", streaming: !!n.streaming, node: n };
      } else {
        ephemeral.push({ id: n.id, pid: p.id, title: n.title || "Session", kind: n.agentKind || "session", closed: false, updatedAt: n.activityAt || n.updatedAt || "", streaming: !!n.streaming });
      }
    }
    for (const n of p.closed || []) {
      if (!n?.id || seen.has(n.id)) continue;
      seen.add(n.id);
      ephemeral.push({ id: n.id, pid: p.id, title: n.title || "Session", kind: n.agentKind || "run", closed: true, updatedAt: n.activityAt || n.updatedAt || "", streaming: false });
    }
  }
  ephemeral.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  return { conversation, ephemeral };
}

/** What an item is waiting on. Marking it read hides it until this changes. */
export function inboxSignature(item) {
  if (!item.waiting && !item.ask) return "";
  return `${item.ask?.ask_id || ""}|${item.waiting ? item.waitingDialog || "waiting" : ""}`;
}

/**
 * Every open session, seen two ways: by what it is about (primes, projects, then standalone) and by where it runs (machines,
 * then workers). `workers` are the roles whose worker is awake; their runs are
 * listed under the project they are for.
 */
export function workModel(s, { legacyProjects = [], includeLegacy = true, streaming = () => false, hidden = () => false } = {}) {
  const byProject = new Map();
  const knownProjects = new Set();
  const byMachine = new Map();
  const standalone = [];
  const seenIds = new Set();
  const primeNames = new Set((s.primes || []).map(p => p.name || p.agent).filter(Boolean));

  const itemsOfProject = name => {
    knownProjects.add(name);
    if (!byProject.has(name)) byProject.set(name, []);
    return byProject.get(name);
  };

  const machineOf = (device, seed = null) => {
    if (!byMachine.has(device)) {
      const hostOnline = seed ? seed.online !== false : false;
      byMachine.set(device, {
        device,
        hostOnline,
        online: hostOnline,
        capabilities: seed?.capabilities || {},
        projects: seed?.projects || [],
        items: [],
      });
    } else if (seed) {
      const m = byMachine.get(device);
      m.hostOnline = seed.online !== false;
      m.online = m.hostOnline || m.items.length > 0;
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
      waitingDialog: r.waitingDialog || "",
    });
    if (r.project) itemsOfProject(r.project).push(entry);
    else standalone.push(entry);
    if (r.device) machineOf(r.device).items.push(entry);
  }

  const roles = [];
  for (const role of s.roles || []) {
    const name = roleName(role);
    const runs = [];
    roles.push({ id: role.id, name, project: role.project, state: role.state, host: CLUSTER, items: runs });
    if (!role.workspace) continue;
    for (const p of s.projects || []) {
      if (p.workspace !== role.workspace) continue;
      for (const n of flatten(p.sessions)) {
        if (hidden({ ...n, agentKind: null }) || seenIds.has(n.id)) continue;
        seenIds.add(n.id);
        const entry = enrich(role.project, {
          id: n.id,
          kind: "session",
          pid: p.id,
          title: runTitle(n.title, role),
          tag: name,
          branch: n.branch,
          updatedAt: n.activityAt || n.updatedAt,
        });
        itemsOfProject(role.project).push(entry);
        runs.push(entry);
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
    .filter(([name, items]) => items.length > 0 && !primeNames.has(name))
    .map(([name, items]) => ({ name, items }))
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));

  const activeNames = new Set(projects.map(p => p.name));
  const idleProjects = [...knownProjects]
    .filter(name => !activeNames.has(name) && !primeNames.has(name))
    .sort((a, b) => a.localeCompare(b));

  const machines = [...byMachine.values()]
    .map(m => ({
      ...m,
      online: m.hostOnline || m.items.length > 0,
      items: [...m.items].sort((a, b) => Number(!a.project) - Number(!b.project) || String(a.project || "").localeCompare(String(b.project || ""))),
    }))
    .sort((a, b) => Number(b.online) - Number(a.online) || Number(b.hostOnline) - Number(a.hostOnline) || a.device.localeCompare(b.device));

  roles.sort((a, b) => a.name.localeCompare(b.name) || String(a.project).localeCompare(String(b.project)));

  // A prime has one persistent conversation session in the sidebar; ephemeral runs and worker-call sessions live in its header info modal.
  const primes = (s.primes || []).filter(p => p.name || p.agent).map(p => {
    const name = p.name || p.agent;
    const proj = primeProjectOf(s, name);
    const { conversation } = primeSessionsOf(s, name);
    const convItem = conversation ? enrich(name, {
      id: conversation.id,
      kind: "session",
      pid: conversation.pid,
      prime: name,
      title: conversation.title || name,
      tag: "prime",
      updatedAt: conversation.updatedAt,
      streaming: conversation.streaming,
    }) : null;
    const waiting = (p.pendingApprovals || 0) > 0 || !!convItem?.waiting;
    const streamingNow = !!p.running || !!convItem?.streaming;
    const unread = !!convItem?.unread;
    return {
      name,
      projectId: proj?.id || null,
      conversation: convItem,
      waiting,
      streaming: streamingNow,
      unread,
      updatedAt: convItem?.updatedAt || p.updatedAt || "",
      items: convItem ? [convItem] : [],
    };
  });
  const workers = roles.filter(r => AWAKE.has(r.state));

  const allItems = [...primes.flatMap(p => p.items), ...projects.flatMap(p => p.items), ...standalone];
  const chatItems = (s.chats || []).map(c => ({
    id: c.id,
    kind: "chat",
    title: c.title || "Chat",
    updatedAt: c.activityAt || c.updatedAt || "",
    streaming: !!streaming(c.id),
    unread: !!s.unread?.[c.id],
    waiting: false,
  }));
  // An ask that names a session belongs to that session's row; the others get their own.
  const asks = s.primeAsks || [];
  const everyone = [...allItems, ...chatItems];
  const byId = new Map(everyone.map(item => [item.id, item]));
  for (const ask of asks) {
    const item = byId.get(ask.target?.session_id || ask.target?.sessionId);
    if (item) item.ask = ask;
  }
  for (const todo of s.todos || []) if (byId.has(todo.id)) byId.get(todo.id).todo = true;
  const isNeedsYou = item => !!(item.waiting || item.unread);
  const inInbox = item => !!(item.todo || item.unread || (inboxSignature(item) && s.dismissed?.[item.id] !== inboxSignature(item)));
  const active = allItems.filter(item => isNeedsYou(item) || item.streaming).sort((a, b) => isNeedsYou(b) - isNeedsYou(a));
  const needsSeen = new Set();
  const needsYou = [];
  for (const item of everyone) {
    if (!inInbox(item) || needsSeen.has(item.id)) continue;
    needsSeen.add(item.id);
    needsYou.push(item);
  }
  for (const p of primes) {
    if (p.waiting && !p.items.some(item => item.waiting) && !asks.some(ask => ask.prime === p.name)) {
      const row = { id: `prime:${p.name}`, kind: "prime-run", prime: p.name, title: p.name, waiting: true, updatedAt: p.updatedAt || "" };
      if (inInbox(row)) needsYou.push(row);
    }
  }
  for (const ask of asks) {
    if (byId.has(ask.target?.session_id || ask.target?.sessionId)) continue;
    const row = { id: `ask:${ask.ask_id}`, kind: "ask", ask, prime: ask.prime, title: ask.subject || ask.prime || "Question", project: ask.prime, waiting: true, updatedAt: ask.updated_at || ask.created_at || "" };
    if (inInbox(row)) needsYou.push(row);
  }
  // Flagged, but not open anywhere right now: its machine is asleep or the session was closed.
  for (const todo of s.todos || []) {
    if (!byId.has(todo.id)) needsYou.push({ ...todo, closed: true, todo: true, updatedAt: todo.at || "" });
  }
  needsYou.sort((a, b) => Number(!!b.waiting) - Number(!!a.waiting) || String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));

  return { projects, idleProjects, standalone, primes, machines, roles, workers, active, needsYou };
}

/**
 * name → colour index below 2 × size. Derived from the name, so every browser agrees; a clash moves to the next free
 * colour. Once all are used they start over from `size`, shown as a split mark.
 */
export function colorsFor(names, size) {
  const colors = new Map();
  let taken = new Set();
  let round = 0;
  for (const name of [...new Set(names)].sort()) {
    if (taken.size === size) { taken = new Set(); round = 1; }
    let color = [...name].reduce((sum, ch) => (sum * 31 + ch.codePointAt(0)) >>> 0, 0) % size;
    while (taken.has(color)) color = (color + 1) % size;
    taken.add(color);
    colors.set(name, color + round * size);
  }
  return colors;
}

export const MACHINE_COLORS = 4;
export const PROJECT_COLORS = 8;
export const machineColors = s => colorsFor([...(s.remoteMachines || []), ...(s.remoteSessions || [])].map(m => m?.device).filter(Boolean), MACHINE_COLORS);

export function targetsFor(s, project) {
  if (!project || project === NO_PROJECT) {
    const machines = (s.remoteMachines || [])
      .filter(m => m.capabilities?.spawn)
      .map(m => ({ id: `machine:${m.device}`, kind: "machine", device: m.device, label: m.device, detail: "Start a session on this machine" }));
    if (project === NO_PROJECT) return machines;
    return [
      { id: "chat", kind: "chat", label: "Quick chat", detail: "A standalone chat with no project" },
      ...machines,
    ];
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
