/* What became of what a person asked for, said on the page wherever they have gone since. */
/* global window, document */
import { h, patch } from './draw.js';

/** Only the last success is shown, and it goes by itself; a failure stays until it is dismissed. */
const STAYS_MS = 6000;
let shown = [];
let serial = 0;

function draw() {
  patch(document.querySelector('#notices'), shown.map((notice) => h('div', { class: `notice${notice.bad ? ' bad' : ''}`, 'data-key': `notice-${notice.id}`, role: notice.bad ? 'alert' : 'status' },
    h('p', { dir: 'auto' }, notice.words),
    notice.bad ? h('button', { type: 'button', class: 'close', 'data-act': 'dismiss', 'data-id': notice.id, 'aria-label': 'Dismiss' }, '×') : null)));
}

export function dismiss(id) {
  shown = shown.filter((notice) => notice.id !== id);
  draw();
}

function add(words, bad) {
  const id = ++serial;
  // Newest first: where the room is short, it is the one in sight.
  shown = [{ id, words, bad }, ...(bad ? shown : shown.filter((notice) => notice.bad))];
  draw();
  if (!bad) window.setTimeout(() => dismiss(id), STAYS_MS);
}

export const done = (words) => add(words, false);
export const failed = (what, why) => add(`${what} failed: ${why}`, true);
