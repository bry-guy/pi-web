// Touch gestures for the phone layout: drag the sidebar open and shut, and swipe a conversation away to close it.
import { mobile } from "./shell.js";
import { store } from "./store.js";

// The system's own Back swipe starts within about this distance of the edge; it must be refused before it begins.
const SYSTEM_EDGE = 24;
const EDGE = 40;
const LOCK = 8;
const FLICK = 0.4; // px per ms
const CLOSE_ROW = 84;

const modalOpen = s => !!(s.logsOpen || s.sessionPicker || s.repoPickerOpen || s.confirm || s.stepsTurn || s.newPanel || s.browsePanel || s.rolePanel || s.machinePanel || s.graduateChat || s.projectMenu || s.primePanelAgent);

/** `root` holds the whole app, `rail()` returns the drawer. */
export function installGestures(root, rail) {
  let drag = null;

  const settle = open => {
    const el = rail();
    el?.classList.remove("dragging");
    if (el) el.style.transform = "";
    store.set({ drawerOpen: open });
  };
  const resetRow = row => {
    row.classList.remove("swiping");
    row.style.transform = "";
    row.parentElement?.classList.remove("swipe-close", "swipe-armed");
  };
  const cancel = () => {
    if (drag?.locked) {
      if (drag.kind === "row") resetRow(drag.row);
      else settle(drag.kind === "shut");
    }
    drag = null;
  };

  root.addEventListener("touchstart", e => {
    if (drag) cancel(); // a second finger
    if (!mobile() || e.touches.length !== 1) return;
    const { clientX: x, clientY: y } = e.touches[0];
    const s = store.state;
    const typing = e.target.closest?.("input, textarea, select");
    let kind = null, row = null;
    if (s.drawerOpen) {
      if (typing || !e.target.closest?.("aside.rail, .drawer-scrim")) return;
      const strip = e.target.closest(".machines-foot");
      if (strip && strip.scrollWidth > strip.clientWidth) return; // it scrolls sideways itself
      row = e.target.closest(".row.conversation:not(.closing)");
      if (row && !row.querySelector(".row-close")) row = null;
      kind = row ? "row" : "shut";
    } else if (s.view === "chat" && !modalOpen(s) && x <= EDGE && !typing) {
      kind = "open";
      // A tap on a control there must still work, so only the bare edge is refused.
      if (x <= SYSTEM_EDGE && e.cancelable && !e.target.closest?.("button, a, [role='button'], [data-act]")) e.preventDefault();
    }
    if (kind) drag = { kind, row, rowId: row?.dataset?.id || null, x, y, dx: 0, at: performance.now(), width: rail()?.offsetWidth || 300, locked: false };
  }, { passive: false });

  root.addEventListener("touchmove", e => {
    if (!drag) return;
    const dx = e.touches[0].clientX - drag.x;
    const dy = Math.abs(e.touches[0].clientY - drag.y);
    if (!drag.locked) {
      if (dy > LOCK && dy > Math.abs(dx)) { drag = null; return; } // a scroll
      const forward = drag.kind === "open" ? dx : -dx;
      if (forward < LOCK) return;
      drag.locked = true;
      if (drag.kind === "row") drag.row.classList.add("swiping");
      else rail()?.classList.add("dragging");
    }
    if (e.cancelable) e.preventDefault();
    drag.dx = dx;
    if (drag.kind === "row") {
      const shift = Math.min(0, dx);
      drag.row.style.transform = `translateX(${shift}px)`;
      drag.row.parentElement?.classList.add("swipe-close");
      drag.row.parentElement?.classList.toggle("swipe-armed", -shift >= CLOSE_ROW);
    } else {
      const shift = drag.kind === "open" ? dx - drag.width : dx;
      const el = rail();
      if (el) el.style.transform = `translateX(${Math.max(-drag.width, Math.min(0, shift))}px)`;
    }
  }, { passive: false });

  root.addEventListener("touchcancel", cancel, { passive: true });
  root.addEventListener("touchend", () => {
    const d = drag;
    drag = null;
    if (!d?.locked) return;
    if (d.kind === "row") {
      const liveRow = d.row?.isConnected ? d.row : (d.rowId ? root.querySelector(`.row.conversation[data-id="${CSS.escape ? CSS.escape(d.rowId) : d.rowId}"]`) : null);
      const close = (liveRow || d.row)?.querySelector(".row-close");
      if (d.row) resetRow(d.row);
      if (liveRow && liveRow !== d.row) resetRow(liveRow);
      if (-d.dx >= CLOSE_ROW) close?.click();
      return;
    }
    const speed = d.dx / Math.max(1, performance.now() - d.at);
    if (d.kind === "open") settle(d.dx > d.width * 0.35 || speed > FLICK);
    else settle(!(-d.dx > d.width * 0.35 || -speed > FLICK));
  }, { passive: true });
}
