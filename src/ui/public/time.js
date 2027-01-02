/*
 * What happened, and where the time went: one linear axis with now at the
 * right. Runs as bars, the loop's passes as a thin strip under them, and the
 * subscription windows under all of it on the same axis.
 */
/* global window, document */
import { api } from './api.js';
import { age, clamp, clock, h, HOUR, initial, MINUTE, s, span } from './draw.js';
import { lineClass } from './map.js';
import { END_WORDS, glyph, itemNumber, PROVIDERS, shortModel, STAGES, windowName } from './marks.js';

const DAY = 24 * HOUR;
const RANGES = [[3, '3 h'], [12, '12 h'], [72, '3 days'], [336, '2 weeks']];
/** The ends that wait for you. Amber says that and nothing else. */
const TROUBLE = new Set(['lost', 'uncertain']);
const BAD_PASS = new Set(['blocked', 'breach']);
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
/** A row of bars and a window's step line, grown into what the screen has to give. */
let ROW = 20;
let BAR = 16;
let TALL = 34;
/** What the header, filters, axis and key take of the screen's height. */
const AROUND = 215;
/** A bar narrower than this says nothing by itself. */
const THIN = 3;

let ctx;
let open;

export function start(context) { ctx = context; }

export function show() {
  open ||= { hours: 12, projects: new Set(), stages: new Set(), models: new Set(), trouble: false, opened: new Set(), focus: new Map() };
  void read();
}

export function polled() {
  if (!open) return;
  const patience = open.hours > 72 ? MINUTE : 10_000;
  if (open.error || (open.revision !== ctx.picture()?.revision && Date.now() - open.readAt > patience)) void read();
}

async function read() {
  const { hours } = open;
  if (open.reading === hours) return;
  open.reading = hours;
  open.revision = ctx.picture()?.revision;
  open.readAt = Date.now();
  try {
    const history = await api(`/api/history?hours=${hours}`);
    if (open.hours === hours) Object.assign(open, { history, of: hours, error: undefined });
  } catch (error) {
    if (open.hours === hours) open.error = error.message;
  }
  if (open.reading === hours) open.reading = undefined;
  ctx.render();
}

const toggle = (set, value) => (set.has(value) ? set.delete(value) : set.add(value));

export function click(element) {
  const { do: what, value } = element.dataset;
  if (what === 'range') {
    open.hours = Number(value);
    open.zoom = undefined;
    void read();
  } else if (what === 'project') toggle(open.projects, value);
  else if (what === 'stage') toggle(open.stages, value);
  else if (what === 'model') toggle(open.models, value);
  else if (what === 'trouble') open.trouble = !open.trouble;
  else if (what === 'clear') { open.projects.clear(); open.stages.clear(); open.models.clear(); open.trouble = false; }
  else if (what === 'open') toggle(open.opened, value);
  // A column of many runs opens onto the hours around it.
  else if (what === 'zoom') open.zoom = { from: Number(element.dataset.at) - 4 * HOUR, to: Number(element.dataset.at) + 5 * HOUR };
  else if (what === 'unzoom') open.zoom = undefined;
  // These take away what was pressed: the keyboard goes to what stands for it now.
  if (what === 'zoom') open.then = { chart: element.closest('svg').dataset.group, from: Number(element.dataset.at) };
  else if (what === 'unzoom' || what === 'clear') open.then = { button: what === 'clear' ? '[data-do="trouble"]' : '[data-do="range"][aria-pressed="true"]' };
  ctx.render();
}

export function afterDraw(root) {
  const then = open?.then;
  if (!then) return;
  open.then = undefined;
  if (then.button) return void root.querySelector(then.button)?.focus();
  const chart = [...root.querySelectorAll('svg[data-group]')].find((svg) => svg.dataset.group === then.chart);
  const marks = [...(chart?.querySelectorAll('[data-mark]') || [])].sort((a, b) => Number(a.dataset.from) - Number(b.dataset.from));
  const next = marks.find((mark) => Number(mark.dataset.from) >= then.from) || marks.at(-1);
  if (!next) return void document.querySelector('[data-do="unzoom"]')?.focus();
  open.focus.set(then.chart, next.dataset.mark);
  for (const mark of marks) mark.setAttribute('tabindex', mark === next ? '0' : '-1');
  next.focus();
}

/** Arrows walk the bars of one project, so it is a single stop for the Tab key. */
export function key(event) {
  const mark = event.target.closest?.('[data-mark]');
  if (!mark) return false;
  if (event.key === 'Enter' || event.key === ' ') {
    mark.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    return true;
  }
  const by = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
  if (!by) return false;
  const chart = mark.closest('svg');
  const marks = [...chart.querySelectorAll('[data-mark]')].sort((a, b) => Number(a.dataset.from) - Number(b.dataset.from));
  const next = marks[clamp(marks.indexOf(mark) + by, 0, marks.length - 1)];
  open.focus.set(chart.dataset.group, next.dataset.mark);
  mark.setAttribute('tabindex', '-1');
  next.setAttribute('tabindex', '0');
  next.focus();
  return true;
}

/* ---------------------------------------------------------------- the axis */

const two = (n) => String(n).padStart(2, '0');
const dayOf = (t) => { const d = new Date(t); return `${DAYS[d.getDay()]} ${d.getDate()}`; };
const stamp = (t, now) => (now - t > 20 * HOUR || t - now > 20 * HOUR ? `${dayOf(t)} ${clock(t)}` : clock(t));

/** Round times of day, or midnights, no closer together than their words. */
function ticks(from, to, width) {
  const most = Math.max(2, Math.floor(width / 80));
  const step = [15 * MINUTE, 30 * MINUTE, HOUR, 2 * HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR, DAY, 2 * DAY, 4 * DAY, 7 * DAY].find((s_) => (to - from) / s_ <= most) || 7 * DAY;
  const start = new Date(from);
  start.setHours(0, 0, 0, 0);
  const out = [];
  for (let t = start.getTime(); t <= to; t += step) {
    if (t < from) continue;
    const d = new Date(t);
    const midnight = d.getHours() === 0 && d.getMinutes() === 0;
    out.push({ t, words: midnight || step >= DAY ? dayOf(t) : `${two(d.getHours())}:${two(d.getMinutes())}`, midnight });
  }
  return out;
}

function scaleOf(width, now) {
  const from = open.zoom ? open.zoom.from : now - open.of * HOUR;
  const to = open.zoom ? Math.min(now, open.zoom.to) : now;
  // Room after now for what is ahead: the next pass and the resets.
  const ahead = open.zoom && open.zoom.to < now ? 0 : clamp(width * 0.09, 46, 110);
  const at = width - ahead - 2;
  const x = (t) => 2 + ((t - from) / (to - from)) * (at - 2);
  return { from, to, width, x, now: at, ahead, ticks: ticks(from, to, at) };
}

const grid = (scale, height) => [
  scale.ticks.map((tick) => s('line', { class: `t-grid${tick.midnight ? ' midnight' : ''}`, x1: scale.x(tick.t), x2: scale.x(tick.t), y1: 0, y2: height })),
  scale.ahead ? [s('rect', { class: 't-ahead', x: scale.now, y: 0, width: scale.width - scale.now, height }), s('line', { class: 't-now', x1: scale.now, x2: scale.now, y1: 0, y2: height })] : null,
];

function axis(scale) {
  return s('svg', { class: 't-axis', 'data-key': 'axis', width: scale.width, height: 22, 'aria-hidden': 'true' },
    s('defs', null, s('pattern', { id: 't-none', width: 7, height: 7, patternUnits: 'userSpaceOnUse', patternTransform: 'rotate(45)' }, s('line', { class: 't-hatch', x1: 1, x2: 1, y1: 0, y2: 7 })),
      s('pattern', { id: 't-stopped', width: 5, height: 5, patternUnits: 'userSpaceOnUse', patternTransform: 'rotate(45)' }, s('line', { class: 't-stopped-line', x1: 1.2, x2: 1.2, y1: 0, y2: 5 }))),
    scale.ticks.filter((tick) => scale.x(tick.t) > 18 && scale.x(tick.t) < scale.now - 46).map((tick) => s('text', { x: scale.x(tick.t), y: 15 }, tick.words)),
    scale.ahead ? s('text', { class: 't-now-word', x: scale.now, y: 15 }, 'now') : null);
}

/* ---------------------------------------------------------------- runs */

const kept = (project, run) => !(open.stages.size && !open.stages.has(run.stage || 'other'))
  && !(open.models.size && !open.models.has(run.model))
  && !(open.trouble && !TROUBLE.has(run.end));

/** Each run on the first row where it does not touch another. */
function pack(runs, most, gap) {
  const ends = [];
  return runs.map((run) => {
    let row = ends.findIndex((end) => end <= run.x);
    if (row < 0 && ends.length < most) row = ends.push(0) - 1;
    const over = row < 0;
    if (over) row = ends.indexOf(Math.min(...ends));
    ends[row] = run.x + run.w + gap;
    return { ...run, row, over };
  });
}


/** The bar's shape says how it ended, as everywhere on the page. */
function shape(end, x, y, w, height) {
  if (end === 'lost') {
    const cut = Math.min(7, w * 0.6);
    return s('path', { class: 't-bar lost', d: `M${x} ${y}H${x + w}L${x + w - cut} ${y + height}H${x}Z` });
  }
  const rect = (cls, inset = 0, extra = {}) => s('rect', { class: cls, x: x + inset, y: y + inset, width: Math.max(1, w - inset * 2), height: height - inset * 2, rx: 2.5, ...extra });
  if (end === 'unconfirmed') return rect('t-bar unconfirmed', 1);
  if (end === 'uncertain') return rect('t-bar uncertain', 0.75);
  if (end === 'stopped') return rect('t-bar stopped', 0.5, { fill: 'url(#t-stopped)' });
  return rect(`t-bar ${end}`);
}

function bar(project, run, y, scale, now, current) {
  const { x, w } = run;
  const words = [run.stage || 'other run', run.ref, shortModel(run.model), run.endedAt || run.end === 'running' ? span(run.to - run.from) : 'end time not recorded', run.old ? 'running as last read' : END_WORDS[run.end], `started ${stamp(run.from, now)}`].filter(Boolean).join(' · ');
  const inside = [];
  if (w >= 18) {
    const mark = glyph(run.provider, 11);
    mark.setAttribute('x', x + 3.5);
    mark.setAttribute('y', y + (BAR - 11) / 2);
    inside.push(mark);
  }
  if (w >= 92) inside.push(s('text', { x: x + 18, y: y + BAR / 2 + 4 }, `${run.ref ? `${itemNumber(run.ref)} ` : ''}${shortModel(run.model)}`.slice(0, Math.floor((w - 22) / 6.4))));
  return s('g', {
    class: `t-run ${run.end}${run.old ? ' old' : ''}`, 'data-key': run.id, 'data-mark': run.id, 'data-from': run.from, 'data-act': 'run', 'data-project': project.id, 'data-run': run.id,
    tabindex: run.id === current ? 0 : -1, role: 'button', 'aria-label': words, 'data-tip': words,
  },
  s('rect', { class: 't-hit', x: x - 1, y: y - 1, width: Math.max(8, w + 2), height: BAR + 2, rx: 3 }),
  shape(run.end, x, y, w, BAR), inside);
}

/** Too many to draw one by one: a column per stretch of time, its height the runs that started in it. */
function density(project, runs, height, scale, now, current) {
  const slice = Math.max(HOUR, Math.ceil(((scale.to - scale.from) / (scale.now / 7)) / HOUR) * HOUR);
  const columns = new Map();
  for (const run of runs) {
    const at = Math.floor(run.from / slice) * slice;
    const column = columns.get(at) || { at, all: 0, trouble: 0, running: 0, asread: 0, stopped: 0, unconfirmed: 0 };
    column.all++;
    if (TROUBLE.has(run.end)) column.trouble++;
    else if (run.end !== 'confirmed') column[run.old ? 'asread' : run.end]++;
    columns.set(at, column);
  }
  const most = Math.max(1, ...[...columns.values()].map((c) => c.all));
  const unit = (height - 4) / most;
  const last = [...columns.keys()].at(-1);
  return [...columns.values()].map((c) => {
    const x = Math.max(0, scale.x(c.at));
    const width = Math.max(2, Math.min(scale.now, scale.x(c.at + slice)) - x - 0.8);
    const words = `${c.all} run${c.all === 1 ? '' : 's'}${c.trouble ? `, ${c.trouble} in trouble` : ''} · ${stamp(c.at, now)}, ${span(slice)}. Press to look closer`;
    // One part for each way of ending, from the top, in the colours their bars have.
    let y = height - c.all * unit;
    const part = (cls, runs, more) => {
      if (!runs) return null;
      y += runs * unit;
      return s('rect', { class: cls, 'data-key': cls, x, y: y - runs * unit, width, height: runs * unit, ...more });
    };
    return s('g', {
      class: 't-column', 'data-key': `d${c.at}`, 'data-mark': `d${c.at}`, 'data-from': c.at, 'data-do': 'zoom', 'data-at': c.at,
      tabindex: `d${c.at}` === current || (!current && c.at === last) ? 0 : -1, role: 'button', 'aria-label': words, 'data-tip': words,
    },
    s('rect', { class: 't-hit', x, y: 0, width, height }),
    part('trouble', c.trouble),
    part('going', c.running),
    part('asread', c.asread),
    part('stopped', c.stopped, { fill: 'url(#t-stopped)' }),
    part('unconfirmed', c.unconfirmed),
    part('done', c.all - c.trouble - c.running - c.asread - c.stopped - c.unconfirmed));
  });
}

/* ---------------------------------------------------------------- passes */

/** How long without a pass or a run before it is a gap in the record and not an idle loop. */
function gapOf(passes) {
  const steps = passes.slice(1).map((p, i) => Date.parse(p.startedAt) - Date.parse(passes[i].startedAt)).sort((a, b) => a - b);
  return Math.max(HOUR, (steps[Math.floor(steps.length / 2)] || 0) * 3);
}

/** Stretches between recorded passes with no record at all. Before the first pass and after the last there is nothing to say. */
function gaps(passes, runs, scale) {
  if (passes.length < 2) return [];
  const limit = gapOf(passes);
  const first = Date.parse(passes[0].startedAt);
  const last = Date.parse(passes.at(-1).startedAt);
  const seen = [...passes.map((p) => [Date.parse(p.startedAt), Date.parse(p.startedAt)]), ...runs.map((r) => [r.from, r.to])].sort((a, b) => a[0] - b[0]);
  const out = [];
  let end = first;
  for (const [from, to] of seen) {
    if (from - end > limit && from <= last) out.push([Math.max(end, scale.from), Math.min(from, scale.to)]);
    end = Math.max(end, to);
  }
  return out.filter(([from, to]) => to > from);
}

const passClass = (result) => (result === 'idle-empty' ? 'idle' : BAD_PASS.has(result) ? 'bad' : result === 'waiting' ? 'waiting' : 'progress');
const BEST = ['idle', 'waiting', 'progress'];

/** Passes in one stall: stalled ones, with at most two others between two of them. */
function stallsOf(passes, scale) {
  const limit = gapOf(passes);
  const out = [];
  let last;
  passes.forEach((pass, i) => {
    if (pass.result !== 'stalled') return;
    const at = Date.parse(pass.startedAt);
    const next = passes[i + 1] ? Date.parse(passes[i + 1].startedAt) : scale.to;
    const to = Math.min(next, at + limit);
    const stall = out.at(-1);
    if (stall && i - last <= 3 && at - stall.to < limit) Object.assign(stall, { to, count: stall.count + 1, because: pass.because });
    else out.push({ at, to, count: 1, because: pass.because, id: pass.id });
    last = i;
  });
  return out.filter((stall) => stall.to > scale.from && stall.at < scale.to);
}

/**
 * The other passes. Where they are closer than a few pixels, each few pixels say
 * the best of what happened in them: progress if any pass produced, else waiting,
 * else idle. A blocked or breached pass is a tick of its own over that.
 */
function thinned(passes, scale) {
  const each = passes.map((pass) => ({
    at: Date.parse(pass.startedAt), kind: passClass(pass.result), count: 1, started: pass.started, because: pass.because, id: pass.id, stalled: pass.result === 'stalled',
  }));
  const rest = each.filter((p) => !p.stalled && p.kind !== 'bad');
  const ticks = each.filter((p) => !p.stalled && p.kind === 'bad');
  if (scale.now / Math.max(1, passes.length) >= 4) return { cells: rest, ticks, slice: 0 };
  const slice = ((scale.to - scale.from) / scale.now) * 8;
  const cells = new Map();
  for (const pass of rest) {
    const key = Math.floor(pass.at / slice);
    const cell = cells.get(key);
    if (!cell) { cells.set(key, { ...pass }); continue; }
    cell.count++;
    cell.started += pass.started;
    if (BEST.indexOf(pass.kind) > BEST.indexOf(cell.kind)) Object.assign(cell, { kind: pass.kind, because: pass.because });
  }
  return { cells: [...cells.values()], ticks, slice };
}

const passWords = { idle: 'idle', progress: 'with progress', waiting: 'waiting', bad: 'blocked or breach' };
const passTip = (b, what, now) => `${b.count} pass${b.count === 1 ? '' : 'es'} ${what}, ${stamp(b.at, now)}${b.count > 1 && b.to ? `, over ${span(b.to - b.at)}` : ''}${b.started ? `, ${b.started} run${b.started === 1 ? '' : 's'} started` : ''}${b.because && b.because !== what ? `: ${b.because}` : ''}`;

/** A stall's length in words, inside its band where it fits, else under it where no longer one took the room. */
function stallWords(stalls, scale) {
  const taken = [];
  const out = new Map();
  for (const stall of [...stalls].sort((a, b) => b.count - a.count)) {
    const x = Math.max(0, scale.x(stall.at));
    const end = Math.min(scale.now, scale.x(stall.to));
    const full = `stalled ${stall.count} pass${stall.count === 1 ? '' : 'es'}, ${span(stall.to - stall.at)}`;
    const width = full.length * 6.4 + 10;
    if (end - x >= width) out.set(stall, { inside: true, text: full, x: (x + end) / 2 });
    else {
      const left = clamp(end - width, 0, Math.max(0, scale.now - width));
      if (taken.some(([a, b]) => left < b && left + width > a)) continue;
      taken.push([left, left + width + 8]);
      out.set(stall, { inside: false, text: full, x: clamp(end, width, scale.now) });
    }
  }
  return out;
}

/** The loop's passes as a thin strip: a stall is one band, neighbouring passes of one kind are one too. */
function passStrip(passes, stalls, words, y, scale, now) {
  const { cells, ticks, slice } = thinned(passes, scale);
  const limit = Math.max(gapOf(passes), slice * 2);
  const bands = [];
  cells.forEach((cell, i) => {
    const { at, kind, count } = cell;
    const next = cells[i + 1] ? cells[i + 1].at : Math.min(scale.to, at + limit / 3);
    const to = Math.min(next, at + limit);
    const last = bands.at(-1);
    if (last && last.kind === kind && at - last.to < limit) Object.assign(last, { to, count: last.count + count, started: last.started + cell.started, because: cell.because });
    else bands.push({ kind, at, to, count, started: cell.started, because: cell.because, id: cell.id });
  });
  const box = (b) => {
    const x = Math.max(0, scale.x(b.at));
    return { x, width: Math.max(1.5, Math.min(scale.now, scale.x(b.to)) - x - 0.5) };
  };
  const seen = open.trouble ? [] : bands.filter((b) => b.to > scale.from && b.at < scale.to);
  return [
    seen.map((b) => {
      const { x, width } = box(b);
      const [dy, height] = b.kind === 'idle' ? [6, 2] : [3, 8];
      return s('g', { 'data-key': b.id, 'data-tip': passTip(b, passWords[b.kind], now) }, s('rect', { class: `t-pass p-${b.kind}`, x, y: y + dy, width, height }));
    }),
    ticks.filter((b) => b.at >= scale.from && b.at <= scale.to).map((b) => {
      const x = scale.x(b.at);
      return s('g', { 'data-key': b.id, 'data-tip': passTip(b, passWords.bad, now) },
        s('rect', { class: 't-hit', x: x - 3, y, width: 9, height: 14 }), s('rect', { class: 't-pass p-bad', x, y, width: 3, height: 14 }));
    }),
    stalls.map((b) => {
      const { x, width } = box(b);
      const label = words.get(b);
      return s('g', { 'data-key': `stall-${b.id}`, 'data-tip': passTip(b, 'stalled', now) },
        s('rect', { class: 't-pass p-stalled', x, y, width: Math.max(3, width), height: 14 }),
        label ? s('text', { class: label.inside ? 't-stall-word' : 't-stall-under', x: label.x, y: y + (label.inside ? 11 : 26) }, label.text) : null);
    }),
  ];
}

/* ---------------------------------------------------------------- one project */

/** What one project has to draw, settled before its sizes, so the sizes can share the screen. */
function prepare(project, index, history, scale, now) {
  const record = history.projects.find((p) => p.id === project.id) || { runs: [], passes: [] };
  const opened = open.opened.has(project.id);
  const all = record.runs.map((read) => {
    // From records that can no longer be read, nothing is still running.
    const run = project.records === 'failed' && read.end === 'running' ? { ...read, end: 'uncertain' } : read;
    const from = Date.parse(run.startedAt);
    // While the console does not answer, a run that was going is drawn only as far as it was read.
    const old = run.end === 'running' && project.readUntil !== undefined;
    const to = run.endedAt ? Date.parse(run.endedAt) : old ? Math.max(from, project.readUntil) : run.end === 'running' ? now : from;
    return { ...run, old, from, to };
  }).filter((run) => run.to >= scale.from && run.from <= scale.to).sort((a, b) => a.from - b.from);
  const runs = all.filter((run) => kept(project, run)).map((run) => {
    const x = Math.max(0, scale.x(run.from));
    return { ...run, x, w: Math.max(THIN, Math.min(scale.now, scale.x(run.to)) - x) };
  });
  const lengths = runs.map((r) => scale.x(r.to) - scale.x(r.from)).sort((a, b) => a - b);
  const groups = opened
    ? [...STAGES, 'other'].map((stage) => ({ stage, runs: runs.filter((r) => (r.stage || 'other') === stage) })).filter((g) => g.runs.length)
    : [{ runs }];
  const packed = groups.map((g) => ({ ...g, runs: pack(g.runs, opened ? 3 : 5, 1) }));
  // Columns for runs too short to see one by one, and for more at once than the rows hold: bars over one another hide how many there are.
  const crowded = packed.flatMap((g) => g.runs).filter((r) => r.over).length > runs.length / 4;
  const dense = runs.length > 12 && ((lengths[Math.floor(lengths.length / 2)] ?? 0) < THIN || crowded);
  const lanes = dense ? groups : packed;
  for (const lane of lanes) lane.rows = dense ? (opened ? 1.4 : 3) : Math.max(1, ...lane.runs.map((r) => r.row + 1));
  const stalls = stallsOf(record.passes, scale);
  const words = stallWords(stalls, scale);
  // A line under the strip for the words of a stall too short to hold them.
  // And one for what is said of the records themselves, which the strip would cross.
  const under = ([...words.values()].some((w) => !w.inside) ? 14 : 0) + (project.records === 'ready' ? 0 : 14);
  return { project, index, record, opened, all, runs, dense, lanes, stalls, words, under, rows: lanes.reduce((n, lane) => n + lane.rows, 0) };
}

function group(prepared, scale, now, stacked) {
  const { project, index, record, opened, all, runs, dense, lanes, stalls, words, under } = prepared;
  let y = 4;
  const marks = [];
  const names = [];
  const current = open.focus.get(project.id);
  const newest = runs.at(-1)?.id;
  for (const lane of lanes) {
    const height = Math.round(lane.rows * ROW);
    // On a narrow screen there is no column for the lane names, so they sit over their lanes.
    if (lane.stage && stacked) {
      marks.push(s('text', { class: 't-lane', 'data-key': `name-${lane.stage}`, x: 2, y: y + 11 }, lane.stage));
      y += 14;
    } else if (lane.stage) names.push(h('span', { 'data-key': lane.stage, style: { top: y + 1 } }, lane.stage));
    if (dense) marks.push(s('g', { 'data-key': lane.stage || 'all', transform: `translate(0 ${y})` }, density(project, lane.runs, height - 2, scale, now, current)));
    else marks.push(lane.runs.map((run) => bar(project, run, y + run.row * ROW, scale, now, runs.some((r) => r.id === current) ? current : newest)));
    y += height;
  }
  const passY = y + 2;
  const height = passY + 18 + under;
  const next = project.records === 'ready' && project.loop.nextPassAt ? Date.parse(project.loop.nextPassAt) : undefined;
  const nextX = next && scale.ahead ? clamp(scale.x(next), scale.now + 6, scale.width - 5) : undefined;

  return h('section', { class: `t-group ${lineClass(index)}`, 'data-key': project.id, 'aria-label': project.name },
    h('div', { class: 't-label', 'data-key': 'label' },
      h('button', { type: 'button', 'data-key': `t-open-${project.id}`, 'data-do': 'open', 'data-value': project.id, 'aria-expanded': opened ? 'true' : 'false', 'aria-label': `${project.name}: lanes by stage`, 'data-tip': opened ? 'Pack the lanes' : 'One lane per stage' },
        h('span', { class: `bullet ${lineClass(index)}`, 'aria-hidden': 'true' }, initial(project.name)), h('span', { class: 't-name', dir: 'auto' }, project.name), h('span', { 'aria-hidden': 'true' }, opened ? '▾' : '▸')),
      names),
    s('svg', { class: 't-chart', 'data-key': 'chart', 'data-group': project.id, width: scale.width, height, role: 'group', 'aria-label': `${project.name}: ${runs.length} runs. Arrow keys move between them` },
      grid(scale, height),
      gaps(record.passes, all, scale).map(([from, to]) => s('rect', { class: 't-gap', x: scale.x(from), y: 0, width: Math.max(1, scale.x(to) - scale.x(from)), height, fill: 'url(#t-none)', 'data-tip': `No record from ${stamp(from, now)} to ${stamp(to, now)}` })),
      marks,
      passStrip(record.passes, stalls, words, passY, scale, now),
      // An empty lane says why once, where the passes would be.
      project.records === 'failed' ? s('text', { class: 't-unarmed t-failed', 'data-key': 'failed', x: 4, y: height - 3 }, 'run records can’t be read')
        : project.records === 'reading' ? s('text', { class: 't-unarmed t-reading', 'data-key': 'reading', x: 4, y: height - 3 }, 'reading records…')
        : project.loop.state === 'not-armed' && !record.passes.some((p) => Date.parse(p.startedAt) >= scale.from && Date.parse(p.startedAt) <= scale.to)
          ? s('text', { class: 't-unarmed', 'data-key': 'unarmed', x: 4, y: passY + 11 }, 'loop not armed') : null,
      nextX ? s('path', { class: 't-next', d: `M${nextX} ${passY}l5 6l-5 6`, 'data-tip': `Next pass ${next > now ? `in ${span(Math.max(MINUTE, next - now))}` : 'due'}` }) : null));
}

/* ---------------------------------------------------------------- windows */

function windowRow(window_, live, scale, now) {
  const height = TALL;
  const y = (percent) => height - 3 - (clamp(percent, 0, 100) / 100) * (height - 7);
  const points = window_.points.map(([at, used]) => [Date.parse(at), used]).sort((a, b) => a[0] - b[0]);
  // The gauges may hold a reading newer than this history: it was measured too.
  const newer = live && Date.parse(live.readAt);
  if (newer && newer > (points.at(-1)?.[0] ?? 0)) points.push([newer, live.usedPercent]);
  const before = points.filter(([at]) => at < scale.from).at(-1);
  const seen = [...(before ? [[scale.from, before[1]]] : []), ...points.filter(([at]) => at >= scale.from && at <= scale.to)];
  const path = seen.map(([at, used], i) => `${i ? `H${scale.x(at)}V` : `M${scale.x(at)} `}${y(used)}`).join('');
  const last = seen.at(-1);
  // Nothing is drawn past the last reading: what the window did since is not known.
  const end = last ? Math.min(scale.now, scale.x(last[0])) : 0;
  const over = last && last[1] > window_.limitPercent;
  const resets = window_.resetsAt ? Date.parse(window_.resetsAt) : undefined;
  const resetX = resets && resets > scale.from ? scale.x(resets) : undefined;
  // A reset just after now would read as the line jumping; its time is written instead.
  const inRoom = resetX !== undefined && resetX <= scale.width - 2 && !(resets > now && resetX < scale.now + 14);
  const name = `${PROVIDERS[window_.provider]} ${windowName(window_.kind)}`;
  const words = `${name}: ${last ? `${Math.round(last[1])}% used, read ${stamp(last[0], now)}` : 'no reading in this stretch'}, limit ${Math.round(window_.limitPercent)}%${resets ? `, resets ${stamp(resets, now)}` : ''}`;
  return h('section', { class: 't-window', 'data-key': `${window_.provider}-${window_.subscription}-${window_.kind}`, 'aria-label': words },
    h('p', { class: 't-label', 'data-key': 'label' }, glyph(window_.provider, 12), h('span', null, windowName(window_.kind)), h('b', { class: over ? 'over' : '' }, last ? `${Math.round(last[1])}%` : '–')),
    s('svg', { class: 't-chart', 'data-key': 'chart', width: scale.width, height, role: 'img', 'aria-label': words, 'data-tip': words },
      grid(scale, height),
      path ? [s('path', { class: 't-area', d: `${path}V${height}H${scale.x(seen[0][0])}Z` }), s('path', { class: 't-step', d: path }), s('circle', { class: 't-read', cx: end, cy: y(last[1]), r: 3 })] : null,
      s('line', { class: `t-limit${over ? ' over' : ''}`, x1: 0, x2: scale.width, y1: y(window_.limitPercent), y2: y(window_.limitPercent) }),
      // The line stops short of the words when it would run through them.
      inRoom ? s('line', { class: 't-reset', x1: resetX, x2: resetX, y1: 2, y2: resetX > scale.width - 52 ? height - 18 : height }) : null,
      resets && scale.ahead && resets > now ? s('text', { class: 't-reset-word', x: scale.width - 2, y: height - 5 }, `↻ ${resets - now > 20 * HOUR ? DAYS[new Date(resets).getDay()] : clock(resets)}`) : null));
}

/* ---------------------------------------------------------------- the view */

const chip = (what, value, on, content, extra = {}) => h('button', { type: 'button', class: 't-chip', 'data-key': `${what}-${value}`, 'data-do': what, 'data-value': value, 'aria-pressed': on ? 'true' : 'false', ...extra }, content);

function filters(picture, history, stacked) {
  const runs = history.projects.flatMap((p) => p.runs);
  const stages = [...STAGES, 'other'].filter((stage) => runs.some((r) => (r.stage || 'other') === stage) || open.stages.has(stage));
  const models = [...new Map(runs.map((r) => [r.model, r.provider]))].sort();
  const active = open.projects.size || open.stages.size || open.models.size || open.trouble;
  const sets = h('div', { class: 't-filters', 'data-key': 'filters', role: 'group', 'aria-label': 'Filters' },
    picture.projects.length > 1 ? h('span', { class: 't-set', 'data-key': 'projects' }, picture.projects.map((p, i) => chip('project', p.id, open.projects.has(p.id), [h('span', { class: `bullet small ${lineClass(i)}`, 'aria-hidden': 'true' }, initial(p.name)), p.name]))) : null,
    h('span', { class: 't-set', 'data-key': 'stages' }, stages.map((stage) => chip('stage', stage, open.stages.has(stage), stage))),
    h('span', { class: 't-set', 'data-key': 'models' }, models.map(([model, provider]) => chip('model', model, open.models.has(model), [glyph(provider, 11), shortModel(model)]))),
    h('span', { class: 't-set', 'data-key': 'trouble' }, chip('trouble', 'only', open.trouble, 'only trouble')),
    active ? h('button', { type: 'button', class: 't-clear', 'data-key': 'clear', 'data-do': 'clear' }, 'clear') : null);
  const count = open.projects.size + open.stages.size + open.models.size + Number(open.trouble);
  return stacked ? h('details', { class: 't-fold', 'data-key': 'fold' }, h('summary', null, count ? `Filter (${count} on)` : 'Filter'), sets) : sets;
}

/** Every colour and shape the view uses, and no other. Columns of many runs sum the endings up. */
const legend = (dense) => h('p', { class: 't-legend', 'data-key': 'legend' },
  ['confirmed', 'unconfirmed', 'stopped', 'lost', 'uncertain', 'running'].map((end) => h('span', { 'data-key': end }, h('i', { class: `past ${end}`, 'aria-hidden': 'true' }), END_WORDS[end])),
  dense ? h('span', { 'data-key': 'trouble' }, h('i', { class: 'key-trouble' }), 'in columns: lost or end unknown') : null,
  h('span', { 'data-key': 'p' }, h('i', { class: 'key-pass' }), 'pass with progress'), h('span', { 'data-key': 'i' }, h('i', { class: 'key-pass p-idle' }), 'idle'), h('span', { 'data-key': 'w' }, h('i', { class: 'key-pass p-waiting' }), 'waiting'),
  h('span', { 'data-key': 'b' }, h('i', { class: 'key-pass p-bad' }), 'blocked or breach'), h('span', { 'data-key': 's' }, h('i', { class: 'key-pass p-stalled' }), 'stall'), h('span', { 'data-key': 'g' }, h('i', { class: 'key-gap' }), 'no record'));

export function draw(width) {
  const picture = ctx.picture();
  const history = open?.history;
  const ranges = h('div', { class: 't-ranges', 'data-key': 'ranges', role: 'group', 'aria-label': 'Time range' },
    RANGES.map(([hours, words]) => chip('range', hours, open?.hours === hours && !open?.zoom, words)),
    open?.zoom ? h('button', { type: 'button', class: 't-chip', 'data-key': 'unzoom', 'data-do': 'unzoom', 'aria-pressed': 'true' }, `${stamp(open.zoom.from, ctx.now())} – ${clock(open.zoom.to)} ×`) : null,
    open?.reading && open.of !== open.hours ? h('span', { class: 'spinner', 'data-key': 'reading', role: 'img', 'aria-label': 'Reading the history' }) : null);
  if (!history) {
    return [h('div', { class: 't-top', 'data-key': 'top' }, ranges), open?.error
      ? h('p', { class: 'view-note bad', 'data-key': 'error', role: 'alert' }, `The history could not be read: ${open.error}. Trying again.`)
      : h('div', { class: 'loading t-loading', 'data-key': 'loading', 'aria-label': 'Reading the history' }, h('i'), h('i'), h('i'))];
  }
  if (!picture.projects.length) return [h('p', { class: 'view-empty', 'data-key': 'empty' }, 'No project yet.')];
  const now = Math.max(Date.parse(history.to), ctx.now() - 2 * MINUTE);
  const stacked = width <= 700;
  const label = stacked ? 0 : 168;
  const scale = scaleOf(Math.max(240, width - label - 24), now);
  const projects = picture.projects.map((p, i) => [p, i]).filter(([p]) => !open.projects.size || open.projects.has(p.id));
  const prepared = projects.map(([p, i]) => prepare(p, i, history, scale, now));
  const windows = [...history.windows].sort((a, b) => `${a.provider}${a.subscription}${a.kind}`.localeCompare(`${b.provider}${b.subscription}${b.kind}`));
  // The lanes and the windows share the height the screen has; a small screen keeps them readable and scrolls.
  const fixed = prepared.reduce((n, p) => n + 26 + p.under + (stacked ? 30 : 0), 0);
  const free = window.innerHeight - AROUND - fixed;
  const rows = prepared.reduce((n, p) => n + p.rows, 0);
  ROW = clamp(Math.floor(free / (rows + 2.6 * windows.length || 1)), 20, 44);
  BAR = Math.min(ROW - 4, 32);
  TALL = clamp(Math.floor((free - ROW * rows) / Math.max(1, windows.length)), 34, 190);
  const live = (w) => picture.windows.find((g) => g.subscription === w.subscription && g.kind === w.kind);
  return [
    h('div', { class: 't-top', 'data-key': 'top' }, ranges, filters(picture, history, stacked)),
    open.error ? h('p', { class: 'view-note bad', 'data-key': 'error', role: 'status' }, `The history could not be read again: ${open.error}. What is shown ends ${age(ctx.now() - Date.parse(history.to))} ago.`) : null,
    h('div', { class: `t-body${stacked ? ' stacked' : ''}`, 'data-key': 'body', style: { '--t-label': `${label}px` } },
      h('div', { class: 't-axis-row', 'data-key': 'axis' }, stacked ? null : h('span'), axis(scale)),
      open.trouble && prepared.every((p) => !p.runs.length) ? h('p', { class: 'view-note', 'data-key': 'no-trouble', role: 'status' }, 'No run shown is lost or of unknown end.') : null,
      prepared.map((p) => group(p, scale, now, stacked)),
      picture.windowsError ? h('p', { class: 'view-note bad', 'data-key': 'windows-error', role: 'status' }, `Subscription windows can’t all be read: ${picture.windowsError}`) : null,
      windows.length ? h('div', { class: 't-windows', 'data-key': 'windows' }, windows.map((w) => windowRow(w, live(w), scale, now))) : null,
      !windows.length && picture.windowsReading ? h('div', { class: 'loading t-windows-reading', 'data-key': 'windows-reading', role: 'status', 'aria-label': 'Reading the subscription windows' }, h('i'), h('i')) : null),
    legend(prepared.some((p) => p.dense)),
  ];
}
