/* "What the marks mean": every mark, drawn as itself, with a few words. */
import { h, s } from './draw.js';
import { capsuleFace, flagFace, passStrip, tube } from './marks.js';

const NOW = 100 * 60_000;
const run = (state, extra = {}) => ({ provider: 'claude', startedAt: new Date(NOW - 12 * 60_000).toISOString(), state, ...extra });
const cap = (r) => h('span', { class: `cap ${r.state}` }, capsuleFace(r, NOW));
const flag = (cls, parts) => h('span', { class: `flag sample${cls}` }, flagFace({ ...parts, shape: 'slim', titleLines: 0 }));
const station = (cls = '') => h('span', { class: `station l0 sample${cls}` }, h('i'));
const line = (...children) => s('svg', { class: 'key-line l0', width: 64, height: 32, viewBox: '0 0 64 32', 'aria-hidden': 'true' }, ...children);
const passes = [['progress', 1], ['progress', 3], ['waiting', 0], ['idle-empty', 0], ['progress', 2], ['idle-empty', 0], ['blocked', 0], ['progress', 1], ['stalled', 0], ['stalled', 0], ['stalled', 0], ['stalled', 0], ['stalled', 0], ['stalled', 0]]
  .map(([result, started]) => ({ result, started }));
const bar = (end) => h('span', { class: `past ${end}` });

export function drawKey() {
  const groups = [
    ['Yours to do', [
      [flag(' stack', { verb: 'Approve', count: 18, wait: '3d' }), 'Items waiting for you: the ask, how many, the oldest. Higher means longer.'],
      [flag(' oldest', { verb: 'Merge', count: 1, wait: '3d' }), 'The oldest wait anywhere'],
      [flag(' held', { verb: 'Held', count: 2 }), 'Holds you placed'],
      [h('span', { class: 'chip-flag sample' }, 'Fault'), 'A fault the loop reported, to read'],
    ]],
    ['Runs', [
      [cap(run('working', { usual: { ms: 20 * 60_000 } })), 'Running: fill is time used of the usual'],
      [cap(run('working', { usual: { ms: 5 * 60_000 } })), 'Over its usual time'],
      [cap(run('working')), 'Running, no usual time yet'],
      [cap(run('quiet')), 'Nothing heard for ten minutes'],
      [cap(run('lost')), 'Lost: its dispatcher is gone'],
      [h('span', { class: 'key-glyphs' }, ['claude', 'openai'].map((provider) => cap(run('working', { provider })))), 'Claude, OpenAI'],
      [h('span', { class: 'fold-runs uncertain' }, '6 end unknown'), 'Old runs nobody knows the end of, or lost ones; press to list'],
    ]],
    ['On the line', [
      [station(), 'A stage'],
      [line(s('line', { class: 'key-unarmed', x1: 0, x2: 64, y1: 16, y2: 16 })), 'Pale line: no loop runs here'],
      [line(s('line', { class: 'key-unsure', x1: 0, x2: 64, y1: 16, y2: 16 })), 'Dotted: the loop’s state is not known'],
      [h('span', { class: 'damaged-mark' }, '2'), 'Damaged files left out; press to list'],
      [station(' passing'), 'The pass is here'],
      [station(' paused'), 'Paused: nothing new starts'],
      [line(s('line', { class: 'track', x1: 0, x2: 30, y1: 16, y2: 16 }), s('g', { class: 'buffer' }, s('rect', { x: 30, y: 2, width: 7, height: 28, rx: 1.5 })), s('line', { class: 'track past', x1: 40, x2: 64, y1: 16, y2: 16 })), 'Stop-line: past it is yours'],
      [h('span', { class: 'queue sample' }, h('span', { class: 'queue-row' }, h('i'), h('i'), h('i'))), 'Queued for the loop'],
      [h('span', { class: 'barrier sample' }, h('i')), 'Blocked'],
      [line(s('line', { class: 'track', x1: 0, x2: 64, y1: 16, y2: 16 }), s('line', { class: 'stall-track', x1: 6, x2: 58, y1: 16, y2: 16 })), 'Stalled here'],
    ]],
    ['Around the lines', [
      [passStrip(passes, 112, 30, { label: 'Passes', key: 'sample', slots: passes.length }), 'Last passes: tall ran more, red below is trouble, a band is a stall'],
      [h('span', { class: 'key-tube' }, tube({ usedPercent: 46, limitPercent: 70, reservedPercent: 14 }, true)), 'Subscription window: used, reserved, limit'],
      [h('span', { class: 'key-tube' }, tube({ usedPercent: 46, limitPercent: 70, reservedPercent: 0, stale: true }, true)), 'Reading too old to act on'],
      [h('span', { class: 'key-bars' }, bar('confirmed'), bar('unconfirmed'), bar('running')), 'Past runs: done, not confirmed, running'],
      [h('span', { class: 'key-bars' }, bar('stopped'), bar('lost'), bar('uncertain')), 'Stopped, lost, end unknown'],
      [h('span', { class: 'spinner' }), 'Being read now'],
    ]],
  ];
  return h('div', { class: 'key-card', role: 'dialog', 'aria-label': 'What the marks mean', 'data-key': 'card' },
    h('header', null, h('h2', null, 'What the marks mean'), h('button', { type: 'button', class: 'close', 'data-act': 'key', 'aria-label': 'Close' }, '×')),
    h('div', { class: 'key-groups' }, groups.map(([title, rows]) => h('section', null, h('h3', null, title),
      h('dl', null, rows.map(([mark, words]) => h('div', null, h('dt', { 'aria-hidden': 'true' }, mark), h('dd', null, words))))))));
}
