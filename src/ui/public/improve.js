/*
 * Which model, effort or prompt does each stage better: one dot per run on a
 * time axis, grouped by variant. Counts are counts; a verdict somebody said and
 * one derived from GitHub are never added together.
 */
/* global window */
import { api } from './api.js';
import { age, clamp, h, HOUR, MINUTE, s, span } from './draw.js';
import { lineClass } from './map.js';
import * as pause from './pause.js';
import { END_WORDS, itemNumber, PROVIDERS, shortModel, STAGES } from './marks.js';

const TOO_FEW = 5;
/**
 * Marks of one plot stand in columns, so that none lies on another. A column holds
 * this many marks; a plot with a taller one draws all its columns as stacked bars.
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

/** The improve stage was paused or resumed. */
export function changed() {
  if (open) void read(true);
}

async function read(again = false) {
  // A read already under way may have begun before what changed.
  if (open.reading && !again) return;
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

/** From the bottom of a column: accepted, rework, rejected, no verdict; of each, what was said first and what is confirmed first. */
const ORDER = ['accepted', 'rework-needed', 'rejected', undefined];
const confirmed = (mark) => mark.end === 'confirmed' || mark.end === 'running';
const kindOf = (mark) => [mark.verdict || 'none', mark.source === 'explicit' ? 'explicit' : 'derived', confirmed(mark) ? 'confirmed' : 'unconfirmed'];
const rank = (mark) => ORDER.indexOf(mark.verdict || undefined) * 4 + (mark.source === 'explicit' ? 0 : 2) + (confirmed(mark) ? 0 : 1);

/** What one run is drawn with, as something that opens it. */
const runHit = (project, mark, current, ...shapes) => s('g', {
  class: 'dot-hit', 'data-dot': mark.run, 'data-key': mark.run, 'data-act': 'run', 'data-project': project.id, 'data-run': mark.run,
  tabindex: mark.run === current ? 0 : -1, role: 'button', 'aria-label': runWords(mark), 'data-tip': runWords(mark),
}, shapes);

const runMark = (project, mark, cx, cy, current) => runHit(project, mark, current,
  s('circle', { class: 'halo', cx, cy, r: 7 }),
  confirmed(mark) ? null : s('circle', { class: 'unconfirmed-ring', cx, cy, r: 6.4 }),
  verdictMark(mark.verdict, mark.source, cx, cy));

/** One run of one kind in a bar is a slice; neighbours of a kind are painted as one piece. */
function stack(marks, cx, base, slice) {
  const pieces = [];
  marks.forEach((mark, i) => {
    const kind = kindOf(mark).join(' ');
    if (pieces.at(-1)?.kind === kind) pieces.at(-1).n++;
    else pieces.push({ kind, from: i, n: 1 });
  });
  return pieces.map(({ kind, from, n }) => {
    const [verdict, source, end] = kind.split(' ');
    const y = base - (from + n) * slice;
    const height = n * slice;
    // A derived verdict is an outline; where that would leave no hollow, a narrower bar.
    const thin = height < 6;
    const half = thin && source === 'derived' && verdict !== 'none' ? 3 : 6;
    return s('g', { 'data-key': `piece-${cx}-${kind}` },
      s('rect', { class: `seg ${verdict} ${source}${thin ? ' thin' : ''}`, x: cx - half, y, width: half * 2, height }),
      // Where a slice is tall enough to see, the runs can be counted.
      slice < 4 ? null : Array.from({ length: n - 1 }, (_, i) => s('line', { class: `seg-cut ${verdict} ${source}`, x1: cx - half, x2: cx + half, y1: y + (i + 1) * slice, y2: y + (i + 1) * slice })),
      end === 'unconfirmed' ? s('rect', { class: 'unconfirmed-ring', x: cx - 8.5, y, width: 17, height }) : null);
  });
}

/** A bar of three pieces, for the key. */
const barIcon = () => s('svg', { class: 'bar-icon', width: 18, height: 16, viewBox: '0 0 18 16', 'aria-hidden': 'true' },
  s('rect', { class: 'seg accepted explicit', x: 3, y: 10, width: 12, height: 5.5 }),
  s('rect', { class: 'seg accepted derived', x: 3, y: 4.5, width: 12, height: 5.5 }),
  s('rect', { class: 'seg none derived', x: 3, y: 1, width: 12, height: 3.5 }),
  s('rect', { class: 'unconfirmed-ring', x: 0.7, y: 1, width: 16.6, height: 3.5 }));

const currentOf = (marks, id) => (marks.some((m) => m.run === open.focus.get(id)) ? open.focus.get(id) : marks.at(-1)?.run);

function plot(project, stage, variant, width, scale, id) {
  const { x, ticks } = scale;
  const columns = new Map();
  for (const mark of variant.marks) {
    const column = mark.ms ? Math.round((x(mark.ms) - 9) / COLUMN) : 0;
    if (!columns.has(column)) columns.set(column, []);
    columns.get(column).push(mark);
  }
  const placed = [...columns].sort((a, b) => a[0] - b[0]).map(([column, marks]) => ({ cx: 9 + column * COLUMN, marks: [...marks].sort((a, b) => rank(a) - rank(b)) }));
  const tallest = Math.max(...placed.map((c) => c.marks.length));
  const bars = tallest > HIGH;
  // All slices are equally high, so that the tallest bar just fits and the shape stays true.
  const slice = bars ? (HIGH * CELL) / tallest : CELL;
  const height = (bars ? HIGH : Math.max(2, tallest)) * CELL + 4;
  const current = currentOf(placed.flatMap((c) => c.marks), id);
  const middle = variant.medianMs ? x(variant.medianMs) : undefined;
  return s('svg', { class: 'plot', width, height: height + 8, 'data-plot': id, 'data-key': 'plot', role: 'group', 'aria-label': `${nameOf(variant)} at ${stage}: run times, ${bars ? 'a slice' : 'a mark'} per run. Arrow keys move between runs` },
    s('line', { class: 'plot-base', x1: 0, x2: width, y1: height + 0.5, y2: height + 0.5 }),
    ticks.map((t) => s('line', { class: 'plot-grid', x1: x(t), x2: x(t), y1: 0, y2: height })),
    // The median runs behind the runs and is marked under the foot.
    middle === undefined ? null : [s('line', { class: 'median', x1: middle, x2: middle, y1: 0, y2: height }),
      s('path', { class: 'median-foot', d: `M${middle} ${height + 1}v7`, 'data-tip': `median ${span(variant.medianMs)}` })],
    placed.map(({ cx, marks }) => (bars ? [
      stack(marks, cx, height - 1, slice),
      marks.map((mark, i) => runHit(project, mark, current, s('rect', { class: 'halo', x: cx - 9, y: height - 1 - (i + 1) * slice, width: 18, height: slice }))),
    ] : marks.map((mark, level) => runMark(project, mark, cx, height - 8 - level * CELL, current)))));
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
  // `total` comes when a setting has more runs than the marks sent.
  const runs = variant.total ? `${n} of ${variant.total} runs` : `${n} run${n === 1 ? '' : 's'}`;
  return h('p', { class: 'variant-name', 'data-key': 'name' },
    h('b', { 'data-tip': `${PROVIDERS[variant.provider]} ${variant.model}, ${promptWords(variant)}` }, nameOf(variant)),
    variant.inUse ? h('span', { class: 'in-use-tag' }, 'in use') : null,
    h('span', { class: 'variant-runs' }, runs));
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
      all ? 'fold the older ones' : `show ${sorted.length - kept} older`) : null,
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

const recordsOf = (picture, id) => picture.projects.find((p) => p.id === id)?.records;

/** What a project's unreadable files leave unsaid. */
function filesUnread(data) {
  const missing = [!data.paused && 'whether it is paused', !data.lastAt && 'when it last ran'].filter(Boolean);
  return `its files can’t all be read${missing.length ? `, so it is not known ${missing.join(' or ')}` : ''}`;
}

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
      data.error ? h('span', { class: 'imp-error', 'data-tip': data.error, role: 'status' }, filesUnread(data)) : null,
      recordsOf(picture, data.id) === 'failed' ? h('span', { class: 'imp-error', role: 'status' }, 'run records can’t be read') : null,
      data.paused ? h('span', { class: 'imp-paused', 'data-tip': `By ${data.paused.by}` }, `Improve paused ${age(ctx.now() - Date.parse(data.paused.at))} ago`) : null,
      h('span', { class: 'dim' }, data.lastAt ? `last improved ${age(ctx.now() - Date.parse(data.lastAt))} ago` : ''),
      // With its files unread, whether it is paused is not known: neither is offered.
      data.error || ctx.offline() ? null : [
        h('button', { type: 'button', class: 'secondary imp-pause', 'data-key': 'pause', ...pause.asks('improve', data.id, 'improve', Boolean(data.paused)) }, data.paused ? 'Resume improve' : 'Pause improve'),
        pause.confirm('improve', data.id, 'improve'),
      ]),
    loose.map((p) => proposal(picture, data, p)),
    stages.length ? h('div', { class: 'imp-stages', 'data-key': 'stages', style: { 'grid-template-columns': `repeat(${columns}, ${column}px)` } },
      stages.map((st) => h('div', { class: 'imp-stage', 'data-key': st.stage },
        h('h3', { 'data-key': 'name' }, st.stage),
        data.proposals.filter((p) => p.stage === st.stage).map((p) => proposal(picture, data, p)),
        stageOf(data, st, column, scale))))
      : recordsOf(picture, data.id) === 'failed' ? null : recordsOf(picture, data.id) === 'reading' ? h('div', { class: 'loading', 'data-key': 'reading', role: 'status', 'aria-label': 'Reading the records' }, h('i'), h('i'), h('i'))
        : h('p', { class: 'dim', 'data-key': 'none' }, 'No run to compare yet.'),
    trust(data));
}

export function draw(width) {
  const picture = ctx.picture();
  if (!open?.data) {
    return [open?.error ? h('p', { class: 'view-note bad', 'data-key': 'error', role: 'alert' }, `The runs could not be read: ${open.error}. Trying again.`)
      : h('div', { class: 'loading imp-loading', 'data-key': 'loading', 'aria-label': 'Reading the runs' }, h('i'), h('i'), h('i'))];
  }
  const shown = open.data.projects.filter((p) => p.stages.length || p.proposals.length || p.trust.length || p.paused || p.error || (recordsOf(picture, p.id) || 'ready') !== 'ready');
  const key_ = (mark, words) => h('span', null, mark, words);
  return [
    h('p', { class: 'imp-legend', 'data-key': 'legend' },
      key_(icon('accepted', 'explicit'), 'accepted'), key_(icon('rework-needed', 'explicit'), 'rework'), key_(icon('rejected', 'explicit'), 'rejected'),
      key_(null, 'filled: you said it'), key_(icon('accepted', 'derived'), 'hollow: derived'), key_(icon(), 'no verdict'), key_(barIcon(), 'a bar: a slice per run'),
      key_(h('i', { class: 'ring-key' }), 'end not confirmed'), key_(h('i', { class: 'median-key' }), 'median'),
      h('span', { class: 'dim' }, 'left to right: run time, log scale')),
    open.error ? h('p', { class: 'view-note bad', 'data-key': 'error', role: 'status' }, `This could not be read again: ${open.error}`) : null,
    shown.length ? shown.map((p) => block(picture, p, picture.projects.findIndex((x) => x.id === p.id), width))
      : h('p', { class: 'view-empty', 'data-key': 'empty' }, 'No stage has a run to compare yet.'),
  ];
}
