import { api } from "./api.js";
import { esc, runWhen } from "./shell.js";

/* ---------------- Settings → Diagnostics ---------------- */
const POLL_MS = 15_000;
const SECRETARY = "secretary";

const entry = (key, title, meta, sub, detail, tone = "") => {
  const head = `<span class="reading-row-top"><span class="reading-row-title">${esc(title)}</span><span class="reading-row-meta ${tone}">${esc(meta)}</span></span>${sub ? `<span class="reading-row-sub">${esc(sub)}</span>` : ""}`;
  return detail
    ? `<details class="reading-row" data-settings-details="${esc(key)}"><summary>${head}</summary><p>${esc(detail)}</p></details>`
    : `<div class="reading-row">${head}</div>`;
};

/** Secretary's asks and runs, newest first. Shadow asks were recorded but never put in the Inbox. */
export function secretaryActivity(asks, runs) {
  return [
    ...asks.filter(ask => ask.prime === SECRETARY).map(ask => ({
      id: ask.ask_id, at: ask.created_at, title: ask.subject || "Question",
      sub: [ask.mode === "shadow" ? "Shadow" : "", ask.status].filter(Boolean).join(" · "),
      detail: [ask.prompt, ask.recommendation && `Suggested: ${ask.recommendation}`, ask.note && `Your note: ${ask.note}`].filter(Boolean).join("\n\n"),
    })),
    ...runs.filter(run => run.prime === SECRETARY).map(run => ({
      id: run.run_id, at: run.created_at, title: `Ran ${String(run.workflow || "").replaceAll("_", "") || "check"}`, sub: run.status, detail: run.error || "",
    })),
  ].sort((a, b) => String(b.at || "").localeCompare(String(a.at || "")));
}

export class Diagnostics {
  constructor(changed) { this.changed = changed; }
  start() {
    if (this.timer) return;
    this.timer = setInterval(() => void this.load(), POLL_MS);
    this.timer.unref?.();
    void this.load();
  }
  stop() { clearInterval(this.timer); this.timer = null; }

  async load() {
    const [status, asks, overview] = await Promise.allSettled([api.diagnostics(), api.primeAsks("?status=all&includeShadow=1&prime=secretary&limit=50"), api.primeRunnerOverview(SECRETARY)]);
    this.error = status.status === "rejected" ? `Could not check services: ${status.reason?.message || status.reason}` : "";
    if (status.status === "fulfilled") this.services = status.value.services || [];
    if (asks.status === "fulfilled" || overview.status === "fulfilled") this.activity = secretaryActivity(asks.value?.asks || [], overview.value?.runs || []);
    this.activityError = asks.status === "rejected" || asks.value?.error || overview.status === "rejected" || overview.value?.error ? "Some Secretary history could not be loaded." : "";
    this.loaded = true;
    if (this.timer) this.changed();
  }

  html() {
    if (!this.loaded) return `<p class="reading-muted">Checking…</p>`;
    const tone = state => state === "warn" || state === "error" ? "warn" : "";
    return `<section class="settings-section diagnostics">
      ${this.error ? `<p class="reading-muted">${esc(this.error)}</p>` : ""}
      ${(this.services || []).map(s => entry(`service:${s.name}`, s.name, s.status, "", s.detail, tone(s.state))).join("")}
      <h3>Secretary</h3>
      ${this.activityError ? `<p class="reading-muted">${esc(this.activityError)}</p>` : ""}
      ${(this.activity || []).map(a => entry(`secretary:${a.id}`, a.title, runWhen(a.at), a.sub, a.detail)).join("") || (this.activityError ? "" : `<p class="reading-muted">Nothing yet.</p>`)}
    </section>`;
  }
}
