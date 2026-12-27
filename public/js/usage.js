// What is left of each account's quotas (Settings → Usage). Accounts, not machines: one row each, wherever it is signed in.
import { api } from "./api.js";
import { esc } from "./shell.js";

const POLL_MS = 1_500;
const GIVE_UP_MS = 60_000;
const FRESH_MS = 2 * 60_000;

function resetsIn(iso) {
  const mins = Math.round((Date.parse(iso || "") - Date.now()) / 60_000);
  if (!Number.isFinite(mins)) return "";
  if (mins <= 0) return "resets now";
  const [d, h, m] = [Math.floor(mins / 1440), Math.floor(mins / 60) % 24, mins % 60];
  return `resets in ${d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`}`;
}

function meter({ label, usedPercent, resetAt }) {
  const left = 100 - usedPercent;
  const shown = left > 0 && left < 1 ? "<1" : String(Math.round(left));
  return `<div class="usage-window ${left <= 10 ? "low" : left <= 25 ? "warn" : ""}"><div class="usage-line"><span>${esc(label)}</span><span><strong>${esc(shown)}% left</strong>${resetAt ? ` · ${esc(resetsIn(resetAt))}` : ""}</span></div>
    <div class="usage-meter" role="meter" aria-label="${esc(label)}, percent left" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(left)}"><span style="width:${left.toFixed(1)}%"></span></div></div>`;
}

export class Usage {
  constructor(changed) {
    this.changed = changed;
    this.report = null;
    this.at = 0;
    this.error = null;
    this.request = null;
  }

  /** Asks again if the last answer is old. Accounts show as they come in; a machine still checking is asked again. */
  async load(refresh = false) {
    if (this.request || (!refresh && Date.now() - this.at < FRESH_MS)) return;
    const request = this.request = {};
    this.error = null;
    this.at = Date.now(); // a failure waits for "Check again" too
    const deadline = this.at + GIVE_UP_MS;
    try {
      for (let first = true; ; first = false) {
        const report = await api.usage(refresh && first);
        if (this.request !== request) return;
        const checking = report.state === "checking";
        if (report.providers.length || !checking) this.report = report;
        if (!checking || Date.now() > deadline) break;
        this.changed();
        await new Promise(resolve => setTimeout(resolve, POLL_MS));
        if (this.request !== request) return;
      }
      if (!this.report) this.error = "The check did not finish. Try again.";
    } catch (err) {
      this.error = err.message || "Could not read usage.";
    }
    this.request = null;
    this.changed();
  }

  /** Leaving the page ends the asking; the next visit starts over. */
  stop() {
    if (this.request) this.at = 0;
    this.request = null;
  }

  html() {
    const { report, error } = this;
    const loading = !!this.request;
    const rows = (report?.providers || []).map(p => `<section class="usage-provider">
      <div class="usage-head"><strong>${esc(p.name)}</strong><small>${esc([p.plan, p.account].filter(Boolean).join(" · "))}</small></div>
      ${(p.windows || []).map(meter).join("")}
      ${p.credits ? `<div class="usage-line"><span>Balance</span><strong>${esc(`${Math.round(p.credits.remaining * 100) / 100} ${p.credits.unit}`)}</strong></div>` : ""}
      ${p.error ? `<div class="usage-note">${esc(p.error)}</div>` : !p.windows?.length && !p.credits ? `<div class="usage-note">No quota reported.</div>` : ""}
    </section>`).join("");
    const empty = !report ? (loading ? "Checking your accounts…" : "")
      : !report.installed ? "Usage is read by CodexBar, which is not installed on this server or on a connected machine."
      : "No account with a quota is signed in.";
    return `${error ? `<div class="panel-error" role="alert">${esc(error)}</div>` : ""}
      ${rows || (empty ? `<div class="panel-empty">${empty}</div>` : "")}
      <div class="usage-foot"><span>Quotas belong to your accounts, so they count use on every machine.</span><button type="button" class="btn btn-secondary btn-sm" data-act="refresh-usage" ${loading ? "disabled" : ""}>${loading ? "Checking…" : "Check again"}</button></div>`;
  }
}
