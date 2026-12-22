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
  const x = (ms) => 8 + (Math.log(ms / low) / Math.log(high / low)) * (width - 16);
  return { x, ticks: TICKS.filter((t) => t > low && t < high) };
}

function plot(project, stage, variant, width, scale, id) {
  const { x, ticks } = scale;
  const columns = new Map();
  // A run whose record cannot say how long it took stands apart at the left.
  const placed = variant.marks.map((mark) => {
    const column = mark.ms ? Math.round(x(mark.ms) / 10) : 0;
    const level = columns.get(column) || 0;
    columns.set(column, level + 1);
    return { mark, column, level };
  });
  const levels = Math.max(1, ...columns.values());
  const step = Math.min(11, 56 / levels);
  const height = Math.round(Math.max(2, levels) * step) + 8;
  const known = variant.marks.some((m) => m.run === open.focus.get(id));
  const current = known ? open.focus.get(id) : variant.marks.at(-1)?.run;
  return s('svg', { class: 'plot', width, height: height + 2, 'data-plot': id, 'data-key': 'plot', role: 'group', 'aria-label': `${nameOf(variant)} at ${stage}: run times, one mark per run. Arrow keys move between runs` },
    s('line', { class: 'plot-base', x1: 0, x2: width, y1: height + 0.5, y2: height + 0.5 }),
    ticks.map((t) => s('line', { class: 'plot-grid', x1: x(t), x2: x(t), y1: 0, y2: height })),
    variant.medianMs ? s('line', { class: 'median', x1: x(variant.medianMs), x2: x(variant.medianMs), y1: 0, y2: height, 'data-tip': `median ${span(variant.medianMs)}` }) : null,
    placed.map(({ mark, column, level }) => {
      const cx = mark.ms ? column * 10 : 5;
      const cy = height - 6 - level * step;
      const words = [mark.ref, mark.ms ? span(mark.ms) : 'time not recorded', mark.verdict ? `${mark.verdict} (${mark.source})` : 'no verdict', mark.end === 'confirmed' ? undefined : END_WORDS[mark.end]].filter(Boolean).join(' · ');
      return s('g', {
        class: 'dot-hit', 'data-dot': mark.run, 'data-key': mark.run, 'data-act': 'run', 'data-project': project.id, 'data-run': mark.run,
        tabindex: mark.run === current ? 0 : -1, role: 'button', 'aria-label': words, 'data-tip': words,
      },
      s('circle', { class: 'halo', cx, cy, r: 7 }),
      mark.end === 'confirmed' || mark.end === 'running' ? null : s('circle', { class: 'unconfirmed-ring', cx, cy, r: 6.6 }),
      verdictMark(mark.verdict, mark.source, cx, cy));
    }));
}

/** How many of each verdict, what was said apart from what was derived. */
function counts(variant) {
  const of = (source) => VERDICTS.map(([verdict, word]) => [verdict, word, variant.marks.filter((m) => m.verdict === verdict && m.source === source).length]).filter(([, , n]) => n);
  const none = variant.marks.filter((m) => !m.verdict).length;
  return h('dl', { class: 'counts', 'data-key': 'counts' }, ['explicit', 'derived'].map((source) => h('div', { 'data-key': source },
    h('dt', null, source === 'explicit' ? 'you said' : 'derived'),
    h('dd', null, of(source).length
      ? of(source).map(([verdict, word, n]) => h('span', { 'data-tip': `${n} ${word}, ${source}` }, icon(verdict, source), h('span', { class: 'sr' }, `${word} `), n))
      : h('span', { class: 'dim' }, '0')))),
  none ? h('div', { 'data-key': 'none' }, h('dt', null, 'no verdict'), h('dd', null, h('span', null, none))) : null);
}

function variantRow(project, stage, variant, width, scale) {
  const id = `${project.id}/${stage}/${variant.provider}/${variant.model}/${variant.effort}/${variant.prompt}`;
  const n = variant.marks.length;
  return h('li', { class: `variant${variant.inUse ? ' in-use' : ''}`, 'data-key': id },
    h('p', { class: 'variant-name', 'data-key': 'name' },
      h('b', { 'data-tip': `${PROVIDERS[variant.provider]} ${variant.model}` }, nameOf(variant)),
      variant.inUse ? h('span', { class: 'in-use-tag' }, 'in use') : null,
      h('span', { class: 'variant-runs' }, `${n} run${n === 1 ? '' : 's'}`)),
    h('p', { class: 'variant-prompt', 'data-key': 'prompt' }, variant.prompt ? `prompt ${variant.prompt}` : 'prompt not recorded',
      n < TOO_FEW ? h('strong', { class: 'too-few' }, 'too few to compare') : null),
    plot(project, stage, variant, width, scale, id),
    counts(variant));
}

const newest = (v) => v.marks.at(-1)?.at || '';

/** The variants of one stage, those in use first; of many, the old ones wait behind one press. */
function variantsOf(project, st, width, scale) {
  const sorted = [...st.variants].sort((a, b) => Number(b.inUse) - Number(a.inUse) || newest(b).localeCompare(newest(a)));
  const id = `${project.id}/${st.stage}`;
  const all = open.older.has(id);
  const kept = sorted.length > MANY ? Math.max(KEPT, sorted.filter((v) => v.inUse).length) : sorted.length;
  return [
    h('ul', { 'data-key': 'variants' }, (all ? sorted : sorted.slice(0, kept)).map((v) => variantRow(project, st.stage, v, width, scale))),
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
        variantsOf(data, st, column, scale),
        axisLine(column, scale))))
      : h('p', { class: 'dim', 'data-key': 'none' }, 'No run to compare yet.'),
    trust(data));
}

export function draw(width) {
  const picture = ctx.picture();
  if (!open?.data) {
    return [open?.error ? h('p', { class: 'view-note bad', 'data-key': 'error', role: 'alert' }, `The runs could not be read: ${open.error}. Trying again.`)
      : h('div', { class: 'loading imp-loading', 'data-key': 'loading', 'aria-label': 'Reading the runs' }, h('i'), h('i'), h('i'))];
  }
  const shown = open.data.projects.filter((p) => p.stages.length || p.proposals.length || p.trust.length || p.paused);
  const key_ = (mark, words) => h('span', null, mark, words);
  return [
    h('p', { class: 'imp-legend', 'data-key': 'legend' },
      key_(icon('accepted', 'explicit'), 'accepted'), key_(icon('rework-needed', 'explicit'), 'rework'), key_(icon('rejected', 'explicit'), 'rejected'),
      key_(null, 'filled: you said it'), key_(icon('accepted', 'derived'), 'hollow: derived'), key_(icon(), 'no verdict'),
      key_(h('i', { class: 'ring-key' }), 'end not confirmed'), key_(h('i', { class: 'median-key' }), 'median'),
      h('span', { class: 'dim' }, 'left to right: run time, log scale')),
    open.error ? h('p', { class: 'view-note bad', 'data-key': 'error', role: 'status' }, `This could not be read again: ${open.error}`) : null,
    shown.length ? shown.map((p) => block(picture, p, picture.projects.findIndex((x) => x.id === p.id), width))
      : h('p', { class: 'view-empty', 'data-key': 'empty' }, 'No stage has a run to compare yet.'),
  ];
}
