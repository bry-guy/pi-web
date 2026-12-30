// Adds a prime's brief.md to the system prompt of every session in its sandbox, so a conversation,
// a workflow step and a scheduled run all know which prime they are. It is fetched from workspaced
// rather than set at sandbox creation, so an edited brief applies without recreating the sandbox.
const REFRESH_MS = 60_000;

export const primeBriefPrompt = brief => `# Your standing brief

You are the prime this brief describes. It says who you are, what you own and what you may do, and it applies in every session.
If it describes a scheduled check, do that check only when a message asks for one. In a conversation, answer what you are asked.

${brief}`;

const UNAVAILABLE = `# Your standing brief

Your brief could not be loaded. You are a prime with a defined role that you cannot see right now. Say so before doing anything else, and do not guess your role or permissions.`;

export default function primeBrief(pi, { fetchImpl = fetch, now = Date.now, env = process.env } = {}) {
  const url = String(env.PI_PRIME_DM_URL || "").trim().replace(/\/+$/, "");
  const token = String(env.PI_PRIME_DM_TOKEN || "").trim();
  if (!url || !token) return;
  let brief = null; // null until a fetch has worked
  let checked = -Infinity;

  async function current() {
    if (now() - checked < REFRESH_MS) return brief;
    try {
      const res = await fetchImpl(`${url}/v1/prime-dm/brief`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5_000) });
      if (!res.ok) throw new Error(`brief answered ${res.status}`);
      brief = String((await res.json()).brief || "").trim();
      checked = now();
    } catch (e) {
      // Keeps the last brief, and tries again on the next message.
      console.warn(`pi-web: could not load this prime's brief: ${e.message}`);
    }
    return brief;
  }

  pi.on("before_agent_start", async event => {
    const text = await current();
    if (text === null) return { systemPrompt: `${event.systemPrompt}\n\n${UNAVAILABLE}` };
    // A scheduled run's message is the brief itself.
    if (!text || event.prompt?.includes(text)) return;
    return { systemPrompt: `${event.systemPrompt}\n\n${primeBriefPrompt(text)}` };
  });
}
