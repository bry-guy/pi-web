import { api } from "./api.js";
import { esc, icon, runWhen, selectSessionById } from "./shell.js";
import { setHTML, store } from "./store.js";

/* ---------------- mem: what earlier sessions decided ---------------- */
const SEARCH_DELAY_MS = 250;
const row = (attr, id, title, meta, sub, extra = "") => `<div class="reading-row"><button type="button" ${attr}="${esc(id)}"><span class="reading-row-top"><span class="reading-row-title">${esc(title)}</span><span class="reading-row-meta">${esc(meta)}</span></span>${sub ? `<span class="reading-row-sub">${esc(sub)}</span>` : ""}</button>${extra}</div>`;
const list = (title, items) => items?.length ? `<h3>${title}</h3><ul>${items.map(item => `<li>${esc(item)}</li>`).join("")}</ul>` : "";

class PiMem extends HTMLElement {
  connectedCallback() {
    this.sessions = null;
    this.results = null;
    this.turns = new Map(); // open search results: turn id -> full text, null while loading
    this.innerHTML = `<div class="scrollable"><div class="reading"><input class="mem-search" type="search" placeholder="Search past sessions" aria-label="Search past sessions"><div class="mem-body"></div></div></div>`;
    this.input = this.querySelector("input");
    this.input.addEventListener("input", () => {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => void this.search(), SEARCH_DELAY_MS);
    });
    this.addEventListener("click", e => this.onClick(e));
    this.unsub = store.subscribe(what => {
      if (what !== "state") return;
      const open = store.state.view === "mem";
      if (open && !this.open) void this.loadSessions();
      this.open = open;
    });
  }
  disconnectedCallback() { this.unsub?.(); clearTimeout(this.timer); }

  async loadSessions() {
    this.render();
    try {
      this.sessions = (await api.memBriefs()).sessions.filter(session => session.goal);
      this.error = "";
    } catch (err) { this.error = `Could not load mem: ${err.message || err}`; }
    this.render();
  }

  async search() {
    const query = this.input.value.trim();
    this.query = query;
    this.results = null;
    this.turns.clear();
    this.error = "";
    this.render();
    if (!query) return;
    try {
      const { results } = await api.memSearch(query);
      if (this.query !== query) return;
      this.results = results;
    } catch (err) {
      if (this.query !== query) return;
      this.error = `Search failed: ${err.message || err}`;
    }
    this.render();
  }

  async onClick(e) {
    const target = e.target.closest("[data-session], [data-turn], [data-back], [data-open]");
    if (!target) return;
    const { session, turn, open } = target.dataset;
    if (session) {
      this.brief = { id: session };
      this.render();
      let next;
      try { next = { id: session, ...(await api.memBrief(session)).brief }; }
      catch (err) { next = { id: session, error: `Could not load this session: ${err.message || err}` }; }
      if (this.brief?.id !== session) return;
      this.brief = next;
    } else if (turn) {
      if (this.turns.delete(turn)) { this.render(); return; }
      this.turns.set(turn, null);
      this.render();
      let text;
      try { text = (await api.memTurn(turn)).turns[0]?.text || "No text recorded."; }
      catch (err) { text = `Could not load: ${err.message || err}`; }
      if (this.turns.has(turn)) this.turns.set(turn, text);
    } else if (open) { selectSessionById(open); return; }
    else this.brief = null;
    this.render();
  }

  briefHtml({ id, error, session, manifest }) {
    const back = `<button type="button" class="reading-back" data-back>${icon("chevronLeft")}<span>Back</span></button>`;
    if (error) return `${back}<p class="reading-muted">${esc(error)}</p>`;
    if (!session) return `${back}<p class="reading-muted">Loading…</p>`;
    const c = manifest?.contract || {};
    const waiting = c.waiting_on || c.question;
    const live = (store.state.remoteSessions || []).some(item => item.id === id);
    return `${back}<h2>${esc(c.goal || session.repo || "Session")}</h2>
      <p class="reading-muted">${esc([session.repo, runWhen(session.updated_at)].filter(Boolean).join(" · "))}${live ? ` · <button type="button" class="reading-link" data-open="${esc(id)}">Open</button>` : ""}</p>
      ${c.summary ? `<p>${esc(c.summary)}</p>` : ""}${waiting ? `<h3>Waiting on</h3><p>${esc(waiting)}</p>` : ""}
      ${list("Decisions", c.decisions || c.arch_decisions)}${list("Assumptions", c.assumptions)}${list("Dead ends", c.dead_ends)}`;
  }

  render() {
    this.input.hidden = !!this.brief;
    const body = this.querySelector(".mem-body");
    const note = text => `<p class="reading-muted">${esc(text)}</p>`;
    if (this.brief) setHTML(body, this.briefHtml(this.brief));
    else if (this.error) setHTML(body, note(this.error));
    else if (this.query) {
      setHTML(body, !this.results ? note("Searching…") : !this.results.length ? note("Nothing found.") : this.results.map(hit => {
        const text = this.turns.get(hit.turn_id);
        return row("data-turn", hit.turn_id, hit.snippet || "", `${hit.repo || ""} · ${runWhen(hit.ts)}`, "", this.turns.has(hit.turn_id) ? `<pre class="reading-excerpt">${esc(text ?? "Loading…")}</pre>` : "");
      }).join(""));
    } else setHTML(body, !this.sessions ? note("Loading…") : !this.sessions.length ? note("No sessions recorded yet.") : this.sessions.map(session => row("data-session", session.session_id, session.goal, runWhen(session.updated_at), session.repo)).join(""));
  }
}

customElements.define("pi-mem", PiMem);
