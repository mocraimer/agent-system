/* The right rail: one tube per provider and declared window. */
import { age, clockDay, h } from './draw.js';
import { glyph, PROVIDERS, tube, windowName, windowWords } from './marks.js';

export function drawGauges(windows, now, { horizontal } = {}) {
  const groups = new Map();
  for (const window of windows) {
    const id = `${window.provider} ${window.subscription}`;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(window);
  }
  return [...groups].map(([id, list]) => {
    const full = list.filter((w) => w.roomPercent <= 0 && !w.stale);
    const resets = full.map((w) => w.resetsAt).filter(Boolean).sort().at(-1);
    return h('section', { class: 'gauge-group', 'data-key': id, 'aria-label': `${PROVIDERS[list[0].provider]} subscription windows` },
      h('h2', { 'data-tip': list[0].subscription }, glyph(list[0].provider, 13), PROVIDERS[list[0].provider]),
      h('div', { class: 'tubes' }, [...list].sort((a, b) => a.kind.localeCompare(b.kind)).map((window) => {
        const words = windowWords(window, now);
        const reset = window.resetsAt ? `↻ ${clockDay(window.resetsAt, now)}` : 'reset unknown';
        return h('div', { class: 'gauge', 'data-key': window.kind, role: 'img', tabindex: 0, 'aria-label': words, 'data-tip': words },
          h('span', { class: `gauge-used${window.usedPercent > window.limitPercent ? ' over' : ''}${window.stale ? ' stale' : ''}` }, `${Math.round(window.usedPercent)}%`),
          tube(window, horizontal),
          h('span', { class: 'gauge-limit' }, `limit ${Math.round(window.limitPercent)}`),
          h('span', { class: 'gauge-name' }, windowName(window.kind)),
          h('span', { class: 'gauge-reset' }, window.stale ? `${age(now - Date.parse(window.readAt))} old` : reset));
      })),
      full.length ? h('p', { class: 'gauge-hold', 'data-key': 'hold' }, resets ? `no new runs until ${clockDay(resets, now)}` : 'no new runs') : null);
  });
}
