/* The marks themselves, drawn once for the map, the panels and the key. */
import { age, clamp, h, MINUTE, s, span } from './draw.js';

/** The verb a flag carries and the question the panel asks, per kind of wait. */
export const ASKS = {
  approve: { verb: 'Approve', question: 'Approve this proposal?' },
  'let-build': { verb: 'Let it build', short: 'Build', question: 'Let the loop build this?' },
  answer: { verb: 'Answer', short: 'Ask', question: 'It has a question for you.' },
  merge: { verb: 'Merge', question: 'Merge this?' },
  close: { verb: 'Close', question: 'Close this ticket?' },
  'release-claim': { verb: 'Free claim', short: 'Free', question: 'Release the claim, so the loop can take it again?' },
  'read-fault': { verb: 'Read fault', short: 'Fault', question: 'The loop reported a fault.' },
  'settle-run': { verb: 'Settle run', short: 'Settle', question: 'A run lost its dispatcher.' },
  look: { verb: 'Look', question: 'This needs a look on GitHub.' },
};
export const MIXED = { verb: 'Decide', question: 'What happens next?' };
export const askWords = (ask) => ASKS[ask] || MIXED;

/** What pressing does, under the flag's own word: the button and the flag say the same thing. */
const DOES = {
  'apply-shaped': 'applies shaped', 'apply-auto': 'applies auto', merge: 'merges now', 'close-completed': 'closes as completed',
  'release-claim': 'releases the claim', 'dismiss-fault': 'dismisses the notice', 'answer-escalation': 'posts your answer', open: 'on GitHub ↗',
};
const ASK_OF = { 'apply-shaped': 'approve', 'apply-auto': 'let-build', merge: 'merge', 'close-completed': 'close', 'release-claim': 'release-claim', 'dismiss-fault': 'read-fault', 'answer-escalation': 'answer', open: 'look' };
export const actionWords = (ask, action) => (action === 'close-not-planned'
  ? { label: 'Close as not planned' }
  : { label: askWords(ask || ASK_OF[action]).verb, note: DOES[action] });

/** What a button says while its action runs, and what is said once it is done. */
const OUTCOMES = {
  'apply-shaped': ['Approving…', (ref) => `Approved ${ref}`],
  'apply-auto': ['Letting it build…', (ref) => `Let ${ref} build`],
  merge: ['Merging…', (ref) => `Merged ${ref}`],
  'close-completed': ['Closing…', (ref) => `Closed ${ref}`],
  'close-not-planned': ['Closing…', (ref) => `Closed ${ref} as not planned`],
  'release-claim': ['Freeing the claim…', (ref) => `Freed the claim on ${ref}`],
  'dismiss-fault': ['Dismissing…', (ref) => `Dismissed the fault ${ref}`],
  'answer-escalation': ['Posting…', (ref) => `Answered ${ref}`],
};
export const busyWords = (action) => OUTCOMES[action]?.[0] || 'Working…';
export const doneWords = (action, ref) => OUTCOMES[action]?.[1](ref) || `Done: ${ref}`;

/** The stages in pass order. */
export const STAGES = ['shape', 'assess', 'sweep', 'review', 'fix', 'merge', 'close', 'release', 'verify'];
export const shortModel = (model) => String(model).replace(/^claude-/, '').replace(/-20\d{6}$/, '');

/** How a run ended, in words; each also has its own shape wherever it is drawn. */
export const END_WORDS = { running: 'running', confirmed: 'done', unconfirmed: 'ended, not confirmed', stopped: 'stopped', lost: 'lost', uncertain: 'end unknown' };

/**
 * A run as a dot, the same shapes as its bar on a time axis: solid confirmed,
 * hollow unconfirmed, hatched stopped, cut end lost, dashed uncertain.
 */
export function endDot(end, cx, cy, r, tip) {
  const attributes = { class: `end-dot ${end}`, 'data-tip': tip };
  if (end === 'lost') return s('path', { ...attributes, d: `M${cx - r} ${cy - r}H${cx + r * 1.2}L${cx - r * 0.1} ${cy + r}H${cx - r}Z` });
  if (end === 'stopped') {
    return s('g', attributes,
      s('circle', { cx, cy, r }),
      s('path', { d: `M${cx - r * 0.7} ${cy + r * 0.7}L${cx + r * 0.7} ${cy - r * 0.7}M${cx - r} ${cy}L${cx} ${cy - r}M${cx} ${cy + r}L${cx + r} ${cy}` }));
  }
  return s('circle', { ...attributes, cx, cy, r });
}

export const PROVIDERS = { claude: 'Claude', openai: 'OpenAI', other: 'Other' };
export const itemNumber = (ref) => String(ref || '').replace(/^PR /, '');

const GLYPHS = {
  claude: () => [s('path', { d: 'M6 .8v10.4M1.5 3.4l9 5.2M10.5 3.4l-9 5.2', 'stroke-linecap': 'round' })],
  openai: () => [s('path', { d: 'M6 1.1 10.3 3.55v4.9L6 10.9 1.7 8.45v-4.9Z', 'stroke-linejoin': 'round' })],
  other: () => [s('circle', { cx: 6, cy: 6, r: 4.4 })],
};
export const glyph = (provider, size = 12) => s('svg', { class: 'glyph', width: size, height: size, viewBox: '0 0 12 12', 'aria-hidden': 'true' }, (GLYPHS[provider] || GLYPHS.other)());

/** A turning mark: something is being read right now. */
export const spinner = (label) => h('span', { class: 'spinner', role: 'img', 'aria-label': label, 'data-tip': label });

/* ---------------------------------------------------------------- flags */

/**
 * The inside of a flag. `shape`: `big` two lines, `slim` one, `tiny` two small
 * lines for a narrow column.
 */
export function flagFace({ verb, short, count, wait, oldest, title, shape, titleLines, width, stacked }) {
  // The narrowest shape takes the short word when the whole verb has no room.
  const word = short && shape === 'tiny' && verb.length * (width < 58 ? 5.6 : 6.4) + 10 > width ? short : verb;
  // On one row the age stands before the count: after it, “2 5d” reads as 25 days.
  const number = count > 1 ? h('b', { class: 'flag-count' }, count) : null;
  const waited = wait ? h('span', { class: 'flag-age' }, shape === 'big' && oldest ? `oldest, ${wait}` : wait) : null;
  return [
    h('span', { class: `flag-head ${shape}` },
      shape === 'tiny'
        ? [h('span', { class: 'flag-verb' }, word), h('span', { class: `flag-row${stacked ? ' stacked' : ''}` }, waited, number)]
        : shape === 'big'
          ? [h('span', { class: 'flag-row' }, h('span', { class: 'flag-verb' }, word), number), waited]
          : [h('span', { class: 'flag-verb' }, word), waited, number]),
    title && titleLines > 0 ? h('span', { class: 'flag-title', dir: 'auto', style: { '-webkit-line-clamp': titleLines } }, title) : null,
  ];
}

/* ---------------------------------------------------------------- runs */

/** States of a run that is no longer going and never said how it ended: its age is enough, in no finer terms. */
export const ENDED_AWAY = new Set(['lost', 'uncertain']);
export const runFor = (run, ms) => (ENDED_AWAY.has(run.state) ? age(ms) : span(ms));

/**
 * The runs of one place as the map draws them: those going on first, each with a
 * capsule of its own. Runs whose end nobody knows share one mark, and so do two
 * or more lost ones, so that old records do not bury what works.
 */
export function splitRuns(runs) {
  const byStart = [...runs].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  const lost = byStart.filter((run) => run.state === 'lost');
  const unknown = byStart.filter((run) => run.state === 'uncertain');
  const shown = byStart.filter((run) => !ENDED_AWAY.has(run.state));
  if (lost.length === 1) shown.push(lost[0]);
  const folded = [];
  if (lost.length > 1) folded.push({ state: 'lost', words: `${lost.length} lost` });
  if (unknown.length) folded.push({ state: 'uncertain', words: `${unknown.length} end unknown` });
  return { shown, folded };
}

/** The one mark for folded runs; pressing it lists them beside their station. */
export const foldedMark = (project, stage, mark, attributes = {}) => h('button', {
  class: `fold-runs ${mark.state}`, type: 'button', 'data-key': `fold-${mark.state}-${project.id}-${stage}`, 'data-act': 'station', 'data-project': project.id, 'data-stage': stage,
  'aria-label': `${mark.words} ${stage === 'other' ? 'outside the stages' : `at ${stage}`} on ${project.name}. List them`, ...attributes,
}, mark.words);

export function runTimes(run, now) {
  const elapsed = Math.max(0, now - Date.parse(run.startedAt));
  const usual = run.usual?.ms;
  return {
    elapsed,
    usual,
    fraction: usual ? clamp(elapsed / usual, 0, 1) : undefined,
    over: usual && elapsed - usual >= MINUTE && !ENDED_AWAY.has(run.state) ? `${span(elapsed - usual)} over usual` : undefined,
    quiet: run.state === 'quiet' ? `quiet${run.lastHeardAt ? ` ${span(now - Date.parse(run.lastHeardAt))}` : ''}` : undefined,
  };
}

/** The word under a capsule that is not simply working. */
export const runWord = (run, times) => times.quiet || { lost: 'lost', uncertain: 'end unknown', old: 'as last read' }[run.state];

/**
 * The capsule's content. A tint fills it by the share of the usual time that has
 * passed, and one that is over that time is solid. Past an hour it says the
 * hours alone; the hint and the panel have the minutes.
 */
export function capsuleFace(run, now) {
  const times = runTimes(run, now);
  const filled = times.fraction !== undefined && (run.state === 'working' || run.state === 'no-steps');
  const over = filled && times.over;
  return h('span', { class: `cap-face${over ? ' over' : ''}`, style: filled && !over ? { '--done': `${Math.round(times.fraction * 100)}%` } : undefined },
    glyph(run.provider),
    run.ref ? h('span', { class: 'cap-ref' }, itemNumber(run.ref)) : null,
    run.old ? null : h('span', { class: 'cap-time' }, runFor(run, times.elapsed).split(' ')[0]));
}

export function runName(run, now) {
  const t = runTimes(run, now);
  return [
    `${PROVIDERS[run.provider]} run${run.stage ? `, ${run.stage}` : ''}${run.ref ? ` on ${run.ref}` : ''}`,
    run.old ? undefined : ENDED_AWAY.has(run.state) ? `started ${age(t.elapsed)} ago` : `${span(t.elapsed)}${t.usual ? ` of usual ${span(t.usual)}` : ''}`,
    runWord(run, t),
  ].filter(Boolean).join(', ');
}

/* ---------------------------------------------------------------- the pass strip */

const TROUBLE = new Set(['blocked', 'stalled', 'breach']);
const SLOTS = 40;

/** The last passes, newest at the right: height is runs started, trouble hangs below, a stall is one band. */
export function passStrip(passes, width, height, { label, key, slots = SLOTS } = {}) {
  const step = width / slots;
  const bar = Math.max(1.5, step - 1.5);
  const base = Math.round(height * 0.66);
  const depth = height - base - 1;
  const first = slots - passes.length;
  const marks = [];
  passes.forEach((pass, i) => {
    const x = (first + i) * step;
    if (pass.result === 'idle-empty') marks.push(s('rect', { class: 'p-idle', x, y: base - 2, width: bar, height: 2 }));
    else if (!TROUBLE.has(pass.result)) {
      const tall = pass.started ? clamp(base * (0.45 + 0.2 * pass.started), 6, base) : 5;
      if (pass.result === 'waiting') marks.push(s('rect', { class: 'p-wait', x: x + 0.5, y: base - tall + 0.5, width: Math.max(1, bar - 1), height: tall - 1 }));
      else marks.push(s('rect', { class: 'p-run', x, y: base - tall, width: bar, height: tall, rx: 0.8 }));
    } else {
      if (pass.started) marks.push(s('rect', { class: 'p-run', x, y: base - 5, width: bar, height: 5 }));
      if (pass.result !== 'stalled') marks.push(s('rect', { class: 'p-bad', x, y: base + 2, width: bar, height: pass.result === 'breach' ? depth - 1 : depth * 0.6 }));
    }
  });
  for (let i = 0; i < passes.length; i++) {
    if (passes[i].result !== 'stalled') continue;
    let end = i;
    while (passes[end + 1]?.result === 'stalled') end++;
    marks.push(s('rect', { class: 'p-stall', x: (first + i) * step, y: base + 2, width: (end - i) * step + bar, height: Math.min(6, depth - 1), rx: 2 }));
    i = end;
  }
  const hits = passes.map((pass, i) => s('rect', {
    class: 'p-hit', x: (first + i) * step, y: 0, width: step, height,
    'data-tip': `${pass.result === 'idle-empty' ? 'idle' : pass.result}, ${pass.started} run${pass.started === 1 ? '' : 's'} started${pass.because ? `: ${pass.because}` : ''}`,
  }));
  return s('svg', { class: 'strip', width, height, role: 'img', tabindex: 0, 'data-key': key || 'strip', 'aria-label': label, 'data-tip': label },
    s('line', { class: 'p-base', x1: 0, x2: width, y1: base + 0.5, y2: base + 0.5 }), marks, hits);
}

/* ---------------------------------------------------------------- windows */

export const windowName = (kind) => (kind === 'weekly' ? 'week' : '5h');

/** One subscription window as a tube: used, what is reserved on top, and the limit. */
export function tube(window, horizontal) {
  const along = (name, value) => ({ [horizontal ? (name === 'start' ? 'left' : 'width') : (name === 'start' ? 'bottom' : 'height')]: `${clamp(value, 0, 100)}%` });
  const used = window.usedPercent;
  return h('span', { class: `tube${horizontal ? ' across' : ''}${window.stale ? ' stale' : ''}`, 'aria-hidden': 'true' },
    h('span', { class: 'tube-glass' },
      h('i', { class: 'tube-used', style: { ...along('start', 0), ...along('size', Math.min(used, window.limitPercent)) } }),
      used > window.limitPercent ? h('i', { class: 'tube-over', style: { ...along('start', window.limitPercent), ...along('size', used - window.limitPercent) } }) : null,
      window.reservedPercent ? h('i', { class: 'tube-held', style: { ...along('start', used), ...along('size', Math.min(window.reservedPercent, 100 - used)) } }) : null),
    h('u', { class: 'tube-limit', style: along('start', window.limitPercent) }));
}

export function windowWords(window, now) {
  return `${PROVIDERS[window.provider]} ${windowName(window.kind)} window: ${Math.round(window.usedPercent)}% used, limit ${Math.round(window.limitPercent)}%`
    + `${window.reservedPercent ? `, ${Math.round(window.reservedPercent)}% reserved` : ''}${window.stale ? `, read ${age(now - Date.parse(window.readAt))} ago` : ''}`;
}
