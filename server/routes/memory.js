// Read-only canonical memory routes for workers with PI_CANONICAL_MEMORY_DIR set.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { isValidSlug, readMemory } from "@bry-guy/pi-canonical-memory/store";

export function register(api, { memoryDir = () => process.env.PI_CANONICAL_MEMORY_DIR || null } = {}) {
  api.get("/memory", async c => {
    const dir = memoryDir();
    if (!dir) return c.json({ configured: false, core: null, topics: [], inboxCount: 0 });
    const snapshot = await readMemory(dir);
    return c.json({
      configured: true,
      core: snapshot.core,
      topics: snapshot.topics.map(t => ({ slug: t.slug, summary: t.summary })),
      inboxCount: snapshot.inbox.length,
    });
  });

  api.get("/memory/topics/:slug", c => {
    const dir = memoryDir();
    if (!dir) return c.json({ error: "memory_not_configured" }, 404);
    const slug = c.req.param("slug");
    if (!isValidSlug(slug)) return c.json({ error: "invalid_slug" }, 400);
    const file = path.join(dir, "canonical", "topics", `${slug}.md`);
    if (!existsSync(file)) return c.json({ error: "topic_not_found" }, 404);
    return c.json({ slug, content: readFileSync(file, "utf8") });
  });
}
