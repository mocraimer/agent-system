/*
 * Which model, effort or prompt does each stage better: one dot per run on a
 * time axis, grouped by variant. Counts are counts; a verdict somebody said and
 * one derived from GitHub are never added together.
 */
/* global window */
import { api } from './api.js';
import { age, clamp, h, HOUR, MINUTE, s, span } from './draw.js';
import { lineClass } from './map.js';
import { END_WORDS, itemNumber, PROVIDERS } from './marks.js';

const STAGES = ['shape', 'assess', 'sweep', 'review', 'fix', 'merge', 'close', 'release', 'verify'];
const TOO_FEW = 5;
/**
 * Marks of one plot stand in columns, so that none lies on another; a column takes
 * this many. A column is wide enough that the "+N" over two neighbours stays apart.
 */
const COLUMN = 20;
const CELL = 14;
const HIGH = 4;
/** A stage with more variants than this folds its older ones; those in use and the newest stay. */
const MANY = 8;
const KEPT = 5;
const VERDICTS = [['accepted', 'accepted'], ['rework-needed', 'rework'], ['rejected', 'rejected']];

let ctx;
let open;

export function start(context) { ctx = context; }

export function show() {
  open ||= { focus: new Map(), older: new Set() };
  void read();
}

export function polled() {
  if (open && (open.error || (open.revision !== ctx.picture()?.revision && Date.now() - open.readAt > 20_000))) void read();
}

async function read() {
  if (open.reading) return;
  open.reading = true;
  open.revision = ctx.picture()?.revision;
  open.readAt = Date.now();
  try {
    open.data = await api('/api/improve');
    open.error = undefined;
  } catch (error) {
    open.error = error.message;
  }
  open.reading = false;
  ctx.render();
}

export function click(element) {
  if (element.dataset.do !== 'older') return;
  const { value } = element.dataset;
  if (open.older.has(value)) open.older.delete(value);
  else open.older.add(value);
  ctx.render();
}

/** Arrows walk one variant's dots, so a plot is a single stop for the Tab key. */
export function key(event) {
  const dot = event.target.closest?.('[data-dot]');
  if (!dot) return false;
  const plot = dot.parentNode;
  const dots = [...plot.querySelectorAll('[data-dot]')];
  if (event.key === 'Enter' || event.key === ' ') {
    dot.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    return true;
  }
  const by = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 }[event.key];
  if (!by) return false;
  const next = dots[clamp(dots.indexOf(dot) + by, 0, dots.length - 1)];
  open.focus.set(plot.dataset.plot, next.dataset.dot);
  dot.setAttribute('tabindex', '-1');
  next.setAttribute('tabindex', '0');
  next.focus();
  return true;
}

/* ---------------------------------------------------------------- the marks */

/** Shape says the verdict, filled says a person said it, hollow that it was derived; a dash is no verdict. */
export function verdictMark(verdict, source, x, y, r = 4.4) {
  if (!verdict) return s('path', { class: 'vd none', d: `M${x - r} ${y}H${x + r}` });
  const cls = `vd ${verdict} ${source === 'explicit' ? 'explicit' : 'derived'}`;
  if (verdict === 'rework-needed') return s('path', { class: cls, d: `M${x} ${y - r * 1.15}L${x + r * 1.1} ${y + r * 0.85}H${x - r * 1.1}Z` });
  if (verdict === 'rejected') return s('rect', { class: cls, x: x - r * 0.9, y: y - r * 0.9, width: r * 1.8, height: r * 1.8 });
  return s('circle', { class: cls, cx: x, cy: y, r });
}
const icon = (verdict, source) => s('svg', { class: 'vd-icon', width: 11, height: 11, viewBox: '0 0 11 11', 'aria-hidden': 'true' }, verdictMark(verdict, source, 5.5, 5.5, 4));

const shortModel = (model) => String(model).replace(/^claude-/, '').replace(/-20\d{6}$/, '');
const nameOf = (v) => [shortModel(v.model), v.effort].filter(Boolean).join(' · ');

const TICKS = [MINUTE / 2, MINUTE, 3 * MINUTE, 10 * MINUTE, 30 * MINUTE, HOUR, 3 * HOUR, 10 * HOUR];

/** One project's runs share a log time axis, so variants and stages line up. */
function axis(project, width) {
  const times = project.stages.flatMap((st) => st.variants.flatMap((v) => v.marks.map((m) => m.ms).filter(Boolean)));
  const low = Math.min(...times, 2 * MINUTE) * 0.85;
  const high = Math.max(...times, 20 * MINUTE) * 1.15;
  // The first column is for runs whose record cannot say how long they took.
  const x = (ms) => COLUMN + 9 + (Math.log(ms / low) / Math.log(high / low)) * (width - COLUMN - 18);
  return { x, ticks: TICKS.filter((t) => t > low && t < high) };
}

const runWords = (mark) => [mark.ref, mark.ms ? span(mark.ms) : 'time not recorded', mark.verdict ? `${mark.verdict} (${mark.source})` : 'no verdict', mark.end === 'confirmed' ? undefined : END_WORDS[mark.end]].filter(Boolean).join(' · ');

/** What somebody said first, what was derived next: what a capped column must not hide. */
const rank = (mark) => (!mark.verdict ? 2 : mark.source === 'explicit' ? 0 : 1);

/** One run as a mark that opens it. */
const runMark = (project, mark, cx, cy, current) => s('g', {
  class: 'dot-hit', 'data-dot': mark.run, 'data-key': mark.run, 'data-act': 'run', 'data-project': project.id, 'data-run': mark.run,
  tabindex: mark.run === current ? 0 : -1, role: 'button', 'aria-label': runWords(mark), 'data-tip': runWords(mark),
},
s('circle', { class: 'halo', cx, cy, r: 7 }),
mark.end === 'confirmed' || mark.end === 'running' ? null : s('circle', { class: 'unconfirmed-ring', cx, cy, r: 6.4 }),
verdictMark(mark.verdict, mark.source, cx, cy));

const currentOf = (marks, id) => (marks.some((m) => m.run === open.focus.get(id)) ? open.focus.get(id) : marks.at(-1)?.run);

function plot(project, stage, variant, width, scale, id) {
  const { x, ticks } = scale;
  const columns = new Map();
  for (const mark of variant.marks) {
    const column = mark.ms ? Math.round((x(mark.ms) - 9) / COLUMN) : 0;
    if (!columns.has(column)) columns.set(column, []);
    columns.get(column).push(mark);
  }
  // A column shows what fits and counts the rest on top of it.
  const placed = [...columns].sort((a, b) => a[0] - b[0]).map(([column, marks]) => {
    const fits = marks.length > HIGH ? HIGH - 1 : marks.length;
    const shown = [...marks].sort((a, b) => rank(a) - rank(b)).slice(0, fits);
    return { cx: 9 + column * COLUMN, shown, more: marks.length - fits, ms: marks[0].ms };
  });
  const levels = Math.max(2, ...placed.map((c) => c.shown.length + (c.more ? 1 : 0)));
  const height = levels * CELL + 4;
  const current = currentOf(placed.flatMap((c) => c.shown), id);
  return s('svg', { class: 'plot', width, height: height + 2, 'data-plot': id, 'data-key': 'plot', role: 'group', 'aria-label': `${nameOf(variant)} at ${stage}: run times, one mark per run. Arrow keys move between runs` },
    s('line', { class: 'plot-base', x1: 0, x2: width, y1: height + 0.5, y2: height + 0.5 }),
    ticks.map((t) => s('line', { class: 'plot-grid', x1: x(t), x2: x(t), y1: 0, y2: height })),
    variant.medianMs ? s('line', { class: 'median', x1: x(variant.medianMs), x2: x(variant.medianMs), y1: 0, y2: height, 'data-tip': `median ${span(variant.medianMs)}` }) : null,
    placed.map(({ cx, shown, more, ms }) => [
      shown.map((mark, level) => runMark(project, mark, cx, height - 8 - level * CELL, current)),
      more ? s('text', { class: 'more-marks', 'data-key': `more-${cx}`, x: cx, y: height - 4 - shown.length * CELL, 'data-tip': `${more} more run${more === 1 ? '' : 's'} ${ms ? `at about ${span(ms)}` : 'whose time was not recorded'}` }, `+${more}`) : null,
    ]));
}

/** What there is of each verdict, as its mark and a number. The key above says what the marks mean. */
function counts(variant) {
  const said = ['explicit', 'derived'].flatMap((source) => VERDICTS.map(([verdict, word]) => [verdict, source, word, variant.marks.filter((m) => m.verdict === verdict && m.source === source).length])).filter(([, , , n]) => n);
  const none = variant.marks.filter((m) => !m.verdict).length;
  const of = (key, mark, n, words) => h('li', { 'data-key': key, 'data-tip': `${n} ${words}` }, mark, n, h('span', { class: 'sr' }, ` ${words}`));
  return h('ul', { class: 'counts', 'data-key': 'counts' },
    said.map(([verdict, source, word, n]) => of(`${source}-${verdict}`, icon(verdict, source), n, `${word}, ${source === 'explicit' ? 'you said' : 'derived'}`)),
    none ? of('none', icon(), none, 'with no verdict') : null);
}

const idOf = (project, stage, v) => `${project.id}/${stage}/${v.provider}/${v.model}/${v.effort}/${v.prompt}`;
const promptWords = (v) => (v.prompt ? `prompt ${v.prompt}` : 'prompt not recorded');

function variantName(variant) {
  const n = variant.marks.length;
  return h('p', { class: 'variant-name', 'data-key': 'name' },
    h('b', { 'data-tip': `${PROVIDERS[variant.provider]} ${variant.model}, ${promptWords(variant)}` }, nameOf(variant)),
    variant.inUse ? h('span', { class: 'in-use-tag' }, 'in use') : null,
    h('span', { class: 'variant-runs' }, `${n} run${n === 1 ? '' : 's'}`));
}

function variantRow(project, stage, variant, width, scale) {
  const id = idOf(project, stage, variant);
  return h('li', { class: `variant${variant.inUse ? ' in-use' : ''}`, 'data-key': id },
    variantName(variant),
    h('p', { class: 'variant-prompt', 'data-key': 'prompt' }, promptWords(variant)),
    plot(project, stage, variant, width, scale, id),
    counts(variant));
}

/** A setting with too few runs to compare takes a line: its name and its runs' marks, without an axis. */
function fewRow(project, stage, variant, width) {
  const id = idOf(project, stage, variant);
  const current = currentOf(variant.marks, id);
  return h('li', { class: `variant few${variant.inUse ? ' in-use' : ''}`, 'data-key': id },
    variantName(variant),
    s('svg', { class: 'plot', width: Math.min(width, variant.marks.length * 16), height: 16, 'data-plot': id, 'data-key': 'plot', role: 'group', 'aria-label': `${nameOf(variant)} at ${stage}: one mark per run. Arrow keys move between runs` },
      variant.marks.map((mark, i) => runMark(project, mark, 8 + i * 16, 8, current))));
}

const newest = (v) => v.marks.at(-1)?.at || '';

/** The variants of one stage, those in use first; of many, the old ones wait behind one press. */
function stageOf(project, st, width, scale) {
  const sorted = [...st.variants].sort((a, b) => Number(b.inUse) - Number(a.inUse) || newest(b).localeCompare(newest(a)));
  const id = `${project.id}/${st.stage}`;
  const all = open.older.has(id);
  const kept = sorted.length > MANY ? Math.max(KEPT, sorted.filter((v) => v.inUse).length) : sorted.length;
  const shown = all ? sorted : sorted.slice(0, kept);
  const full = shown.filter((v) => v.marks.length >= TOO_FEW);
  const few = shown.filter((v) => v.marks.length < TOO_FEW);
  const said = st.variants.some((v) => v.marks.some((m) => m.source === 'explicit'));
  return [
    said ? null : h('p', { class: 'imp-unsaid', 'data-key': 'unsaid' }, 'no verdict from you yet'),
    full.length ? [h('ul', { 'data-key': 'variants' }, full.map((v) => variantRow(project, st.stage, v, width, scale))), axisLine(width, scale)] : null,
    few.length ? h('section', { class: 'imp-few', 'data-key': 'few', 'aria-label': `${st.stage}: too few runs to compare` },
      h('h4', null, 'too few to compare'), h('ul', null, few.map((v) => fewRow(project, st.stage, v, width)))) : null,
    sorted.length > kept ? h('button', { type: 'button', class: 'imp-older', 'data-key': `older-${id}`, 'data-do': 'older', 'data-value': id, 'aria-expanded': all ? 'true' : 'false' },
      all ? 'fold the older ones' : `+${sorted.length - kept} older`) : null,
  ];
}

function proposal(picture, project, item) {
  const live = picture.projects.find((p) => p.id === project.id);
  const stage = live?.stations.find((st) => st.pile?.refs.includes(item.ref))?.stage;
  return h('p', { class: 'proposal', 'data-key': item.ref },
    h('button', {
      type: 'button', 'data-key': `proposal-${item.ref}`, 'data-project': project.id, 'data-ref': item.ref,
      ...(stage ? { 'data-act': 'pile', 'data-stage': stage } : { 'data-act': 'record' }),
      'aria-label': `Proposed change ${item.ref}: ${item.title}. Open the decision`,
    }, h('b', null, `Proposed ${itemNumber(item.ref)}`), h('span', { dir: 'auto' }, item.title), item.openedAt ? h('em', null, age(ctx.now() - Date.parse(item.openedAt))) : null));
}

function axisLine(width, scale) {
  return s('svg', { class: 'plot-axis', width, height: 16, 'aria-hidden': 'true', 'data-key': 'axis' },
    scale.ticks.map((t) => s('text', { x: scale.x(t), y: 12 }, t < MINUTE ? '30s' : t < HOUR ? `${t / MINUTE}m` : `${t / HOUR}h`)));
}

/** How far each kind of work is let go, on the line, and what stands behind that. */
function trust(project) {
  if (!project.trust.length) return null;
  return h('section', { class: 'trust', 'data-key': 'trust', 'aria-label': 'Trust per work type', tabindex: 0 },
    h('h3', null, 'How far each kind of work goes, and what is behind it'),
    h('div', { class: 'trust-row trust-heads', 'aria-hidden': 'true' }, h('span'), STAGES.map((stage) => h('span', null, stage))),
    project.trust.map((t) => {
      const end = STAGES.indexOf(t.stopAfter);
      return h('div', { class: 'trust-row', 'data-key': t.workType, role: 'group', 'aria-label': `${t.workType}: goes as far as ${t.stopAfter}` },
        h('b', { class: 'trust-type' }, t.workType.replace(/^type:/, '')),
        STAGES.map((stage, i) => {
          const c = t.stages.find((x) => x.stage === stage);
          const count = (n, kind, word) => (n ? h('span', { class: kind, 'data-tip': `${n} ${word}` }, h('i', { class: `m-${kind}`, 'aria-hidden': 'true' }), n, h('span', { class: 'sr' }, ` ${word}`)) : null);
          return h('span', { class: `trust-cell${i > end ? ' beyond' : ''}${i === end ? ' last' : ''}`, 'data-key': stage },
            c ? [count(c.runs, 'run', 'runs'), count(c.reviews, 'review', 'reviews'), count(c.findings, 'finding', 'findings'), count(c.escalations, 'escalation', 'escalations')] : null);
        }));
    }),
    h('p', { class: 'trust-legend' }, h('i', { class: 'm-run' }), ' runs ', h('i', { class: 'm-review' }), ' reviews ', h('i', { class: 'm-finding' }), ' findings ', h('i', { class: 'm-escalation' }), ' escalations'));
}

const readingRecords = (picture, id) => picture.projects.find((p) => p.id === id)?.records === 'reading';

function block(picture, data, index, width) {
  const live = picture.projects.find((p) => p.id === data.id);
  const name = live?.name || data.id;
  const stages = data.stages.filter((st) => st.variants.some((v) => v.marks.length));
  const inner = width - 40;
  const columns = clamp(Math.floor((inner + 24) / 310), 1, Math.max(1, Math.min(4, stages.length)));
  const column = Math.min(420, Math.floor((inner - (columns - 1) * 24) / columns));
  const scale = axis(data, column);
  const loose = data.proposals.filter((p) => !stages.some((st) => st.stage === p.stage));
  return h('section', { class: `imp-project ${lineClass(index)}`, 'data-key': data.id, 'aria-label': name },
    h('header', { 'data-key': 'head' },
      h('span', { class: `bullet ${lineClass(index)}`, 'aria-hidden': 'true' }, [...name][0].toUpperCase()),
      h('h2', { dir: 'auto' }, name),
      data.paused ? h('span', { class: 'imp-paused', 'data-tip': `By ${data.paused.by}` }, `Improve paused ${age(ctx.now() - Date.parse(data.paused.at))} ago`) : null,
      h('span', { class: 'dim' }, data.lastAt ? `last improved ${age(ctx.now() - Date.parse(data.lastAt))} ago` : '')),
    loose.map((p) => proposal(picture, data, p)),
    stages.length ? h('div', { class: 'imp-stages', 'data-key': 'stages', style: { 'grid-template-columns': `repeat(${columns}, ${column}px)` } },
      stages.map((st) => h('div', { class: 'imp-stage', 'data-key': st.stage },
        h('h3', { 'data-key': 'name' }, st.stage),
        data.proposals.filter((p) => p.stage === st.stage).map((p) => proposal(picture, data, p)),
        stageOf(data, st, column, scale))))
      : readingRecords(picture, data.id) ? h('div', { class: 'loading', 'data-key': 'reading', role: 'status', 'aria-label': 'Reading the records' }, h('i'), h('i'), h('i'))
        : h('p', { class: 'dim', 'data-key': 'none' }, 'No run to compare yet.'),
    trust(data));
}

export function draw(width) {
  const picture = ctx.picture();
  if (!open?.data) {
    return [open?.error ? h('p', { class: 'view-note bad', 'data-key': 'error', role: 'alert' }, `The runs could not be read: ${open.error}. Trying again.`)
      : h('div', { class: 'loading imp-loading', 'data-key': 'loading', 'aria-label': 'Reading the runs' }, h('i'), h('i'), h('i'))];
  }
  const shown = open.data.projects.filter((p) => p.stages.length || p.proposals.length || p.trust.length || p.paused || readingRecords(picture, p.id));
  const key_ = (mark, words) => h('span', null, mark, words);
  return [
    h('p', { class: 'imp-legend', 'data-key': 'legend' },
      key_(icon('accepted', 'explicit'), 'accepted'), key_(icon('rework-needed', 'explicit'), 'rework'), key_(icon('rejected', 'explicit'), 'rejected'),
      key_(null, 'filled: you said it'), key_(icon('accepted', 'derived'), 'hollow: derived'), key_(icon(), 'no verdict'), key_(h('b', null, '+N'), 'runs that do not fit'),
      key_(h('i', { class: 'ring-key' }), 'end not confirmed'), key_(h('i', { class: 'median-key' }), 'median'),
      h('span', { class: 'dim' }, 'left to right: run time, log scale')),
    open.error ? h('p', { class: 'view-note bad', 'data-key': 'error', role: 'status' }, `This could not be read again: ${open.error}`) : null,
    shown.length ? shown.map((p) => block(picture, p, picture.projects.findIndex((x) => x.id === p.id), width))
      : h('p', { class: 'view-empty', 'data-key': 'empty' }, 'No stage has a run to compare yet.'),
  ];
}
