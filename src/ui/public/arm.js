/*
 * A button that has only just appeared is not one a person has seen: a second
 * click aimed at what stood there before would press it. It arms after a moment.
 * The buttons of one place carry one `data-arm` key, new whenever they are.
 */
/* global window, document */

const ARM_MS = 700;
const shown = new Map();
let serial = 0;
/** The button the keyboard was on when it was disarmed, which takes the focus from it. */
let left;

/** A part of a key that no earlier showing had. */
export const fresh = () => ++serial;
export const armed = (key) => shown.get(key)?.ready === true;

/** The buttons on screen have moved: each starts its wait again at the next drawing. */
export function rearm() {
  if (document.activeElement?.closest('[data-arm]')) left = document.activeElement;
  for (const entry of shown.values()) window.clearTimeout(entry.timer);
  shown.clear();
}

/** An armed button gets the keyboard back, unless the person has gone elsewhere with it. */
function giveBack() {
  if (left?.isConnected && left.disabled) return;
  if (left?.isConnected && document.activeElement === document.body) left.focus({ preventScroll: true });
  left = undefined;
}

/** After each drawing: start the clock of the buttons that have appeared, forget those that have gone. */
export function settle(render) {
  const on = new Set([...document.querySelectorAll('[data-arm]')].filter((node) => node.getClientRects().length).map((node) => node.dataset.arm));
  for (const [key, entry] of shown) {
    if (on.has(key)) continue;
    window.clearTimeout(entry.timer);
    shown.delete(key);
  }
  for (const key of on) {
    if (shown.has(key)) continue;
    const entry = { ready: false };
    entry.timer = window.setTimeout(() => { entry.ready = true; render(); giveBack(); }, ARM_MS);
    shown.set(key, entry);
  }
}
