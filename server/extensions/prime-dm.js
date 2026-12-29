// Switchboard DM tools (`dm_peers`, `dm_send`) for Prime sandboxes.
// Loaded only when workspaced injects PI_PRIME_DM_URL and PI_PRIME_DM_TOKEN (never for role workers).
const reply = text => ({ content: [{ type: "text", text }], details: undefined });

function dmConfig() {
  const url = String(process.env.PI_PRIME_DM_URL || "").trim().replace(/\/+$/, "");
  const token = String(process.env.PI_PRIME_DM_TOKEN || "").trim();
  return url && token ? { url, token } : null;
}

async function dmFetch(path, init = {}) {
  const cfg = dmConfig();
  if (!cfg) throw new Error("Prime DMs are not configured in this sandbox.");
  const res = await fetch(`${cfg.url}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${cfg.token}`,
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...init.headers,
    },
    signal: AbortSignal.timeout(15_000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `DM request failed (${res.status})`);
  return body;
}

export default function primeDm(pi) {
  if (!dmConfig()) return;

  pi.registerTool({
    name: "dm_peers",
    label: "DM peers",
    description: "Lists active Switchboard peers across Bryan's machines and other Primes that you can message with dm_send.",
    promptSnippet: "List active Switchboard peers you can DM",
    parameters: { type: "object", properties: {} },
    async execute() {
      const data = await dmFetch("/v1/prime-dm/peers");
      const peers = Array.isArray(data.peers) ? data.peers : [];
      if (!peers.length) return reply(`You are ${data.self || "prime"}. No other peers are currently online.`);
      const lines = peers.map(p => {
        const flags = [p.sendOnly ? "send-only" : null, p.displayName && p.displayName !== p.name ? p.displayName : null].filter(Boolean);
        return `- ${p.address}${flags.length ? ` (${flags.join(", ")})` : ""}`;
      });
      return reply(`You are ${data.self || "prime"}.\n${lines.join("\n")}`);
    },
  });

  pi.registerTool({
    name: "dm_send",
    label: "Send DM",
    description: "Send a direct message over Switchboard to another agent session or Prime (for example `mac/pi:swarm`, `tau/pi:pi-web`, or `prime/pi:labrat`). Your identity is always pinned to your own `prime/pi:<name>` address.",
    promptSnippet: "Send a Switchboard DM to another session or Prime",
    parameters: {
      type: "object",
      required: ["to", "text"],
      properties: {
        to: { type: "string", description: "Target peer address from dm_peers (e.g. `mac/pi:swarm`, `tau/pi:pi-web`, `prime/pi:labrat`)." },
        text: { type: "string", description: "Concise plain-text message to send." },
        queue_mode: { type: "string", enum: ["off", "blip", "always"], description: "Queue if the target is briefly offline (default: blip)." },
      },
    },
    async execute(_toolCallId, params) {
      const out = await dmFetch("/v1/prime-dm/send", {
        method: "POST",
        body: JSON.stringify({
          to: String(params.to || "").trim(),
          text: String(params.text || "").trim(),
          ...(params.queue_mode ? { queueMode: params.queue_mode } : {}),
        }),
      });
      return reply(JSON.stringify(out));
    },
  });
}
