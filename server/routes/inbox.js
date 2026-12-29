// Conversations flagged "to do" by hand. Kept on the server so a flag set on the phone shows on the laptop,
// with a snapshot of each one so it stays listed while its machine is asleep.
import fs from "node:fs";
import path from "node:path";
import { atomicWrite } from "../credential-store.js";
import { appHome } from "../config.js";

const ID_RE = /^[a-zA-Z0-9_.:-]{1,160}$/;
const KINDS = new Set(["remote", "session", "chat"]);
const MAX_TODOS = 200;
const text = (value, max = 200) => typeof value === "string" ? value.trim().slice(0, max) : "";

export function createTodos({ file = () => path.join(appHome(), "inbox-todos.json"), hub = null, now = () => new Date().toISOString() } = {}) {
  function list() {
    try {
      const saved = JSON.parse(fs.readFileSync(file(), "utf8"));
      return Array.isArray(saved?.todos) ? saved.todos.filter(todo => ID_RE.test(todo?.id || "")) : [];
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
  }
  function save(todos) {
    atomicWrite(file(), { todos });
    hub?.emit(null, "inbox_todos", { todos });
    return todos;
  }
  return {
    list,
    set(id, body = {}) {
      const todo = {
        id,
        kind: KINDS.has(body.kind) ? body.kind : "session",
        title: text(body.title) || "Session",
        device: text(body.device),
        project: text(body.project),
        at: now(),
      };
      return save([...list().filter(item => item.id !== id), todo].slice(-MAX_TODOS));
    },
    clear: id => save(list().filter(item => item.id !== id)),
  };
}

export function register(api, { hub, todos = createTodos({ hub }) } = {}) {
  api.get("/inbox/todos", c => c.json({ todos: todos.list() }));
  api.put("/inbox/todos/:id", async c => {
    const id = c.req.param("id");
    if (!ID_RE.test(id)) return c.json({ error: "invalid_session_id" }, 400);
    const body = await c.req.json().catch(() => null);
    return c.json({ todos: todos.set(id, body || {}) });
  });
  api.delete("/inbox/todos/:id", c => {
    const id = c.req.param("id");
    if (!ID_RE.test(id)) return c.json({ error: "invalid_session_id" }, 400);
    return c.json({ todos: todos.clear(id) });
  });
}
