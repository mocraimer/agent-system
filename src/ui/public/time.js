/*
 * What happened, and where the time went: one linear axis with now at the
 * right. Runs as bars, the loop's passes as a thin strip under them, and the
 * subscription windows under all of it on the same axis.
 */
/* global window */
import { api } from './api.js';
import { age, clamp, clock, h, HOUR, initial, MINUTE, s, span } from './draw.js';
import { lineClass } from './map.js';
import { END_WORDS, glyph, itemNumber, PROVIDERS, windowName } from './marks.js';

const DAY = 24 * HOUR;
const RANGES = [[3, '3 h'], [12, '12 h'], [72, '3 days'], [336, '2 weeks']];
const STAGES = ['shape', 'assess', 'sweep', 'review', 'fix', 'merge', 'close', 'release', 'verify'];
const TROUBLE = new Set(['unconfirmed', 'stopped', 'lost', 'uncertain']);
const BAD_PASS = new Set(['blocked', 'stalled', 'breach']);
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
/** A row of bars and a window's step line, grown into what the screen has to give. */
let ROW = 20;
let BAR = 16;
let TALL = 34;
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
  ctx.render();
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
    if (row < 0) row = ends.indexOf(Math.min(...ends));
    ends[row] = run.x + run.w + gap;
    return { ...run, row };
  });
}

const shortModel = (model) => String(model).replace(/^claude-/, '').replace(/-20\d{6}$/, '');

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
  const words = [run.stage || 'other run', run.ref, shortModel(run.model), run.endedAt || run.end === 'running' ? span(run.to - run.from) : 'end time not recorded', END_WORDS[run.end], `started ${stamp(run.from, now)}`].filter(Boolean).join(' · ');
  const inside = [];
  if (w >= 18) {
    const mark = glyph(run.provider, 11);
    mark.setAttribute('x', x + 3.5);
    mark.setAttribute('y', y + (BAR - 11) / 2);
    inside.push(mark);
  }
  if (w >= 92) inside.push(s('text', { x: x + 18, y: y + BAR / 2 + 4 }, `${run.ref ? `${itemNumber(run.ref)} ` : ''}${shortModel(run.model)}`.slice(0, Math.floor((w - 22) / 6.4))));
  return s('g', {
    class: `t-run ${run.end}`, 'data-key': run.id, 'data-mark': run.id, 'data-from': run.from, 'data-act': 'run', 'data-project': project.id, 'data-run': run.id,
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
    const column = columns.get(at) || { at, all: 0, trouble: 0, running: 0 };
    column.all++;
    if (TROUBLE.has(run.end)) column.trouble++;
    if (run.end === 'running') column.running++;
    columns.set(at, column);
  }
  const most = Math.max(1, ...[...columns.values()].map((c) => c.all));
  const unit = (height - 4) / most;
  const last = [...columns.keys()].at(-1);
  return [...columns.values()].map((c) => {
    const x = Math.max(0, scale.x(c.at));
    const width = Math.max(2, Math.min(scale.now, scale.x(c.at + slice)) - x - 0.8);
    const words = `${c.all} run${c.all === 1 ? '' : 's'}${c.trouble ? `, ${c.trouble} in trouble` : ''} · ${stamp(c.at, now)}, ${span(slice)}. Press to look closer`;
    const trouble = c.trouble * unit;
    const running = c.running * unit;
    return s('g', {
      class: 't-column', 'data-key': `d${c.at}`, 'data-mark': `d${c.at}`, 'data-from': c.at, 'data-do': 'zoom', 'data-at': c.at,
      tabindex: `d${c.at}` === current || (!current && c.at === last) ? 0 : -1, role: 'button', 'aria-label': words, 'data-tip': words,
    },
    s('rect', { class: 't-hit', x, y: 0, width, height }),
    s('rect', { class: 'done', x, y: height - c.all * unit, width, height: c.all * unit }),
    c.trouble ? s('rect', { class: 'trouble', x, y: height - c.all * unit, width, height: trouble }) : null,
    c.running ? s('rect', { class: 'going', x, y: height - c.all * unit + trouble, width, height: running }) : null);
  });
}

/* ---------------------------------------------------------------- passes */

/** How long without a pass or a run before it is a gap in the record and not an idle loop. */
function gapOf(passes) {
  const steps = passes.slice(1).map((p, i) => Date.parse(p.startedAt) - Date.parse(passes[i].startedAt)).sort((a, b) => a - b);
  return Math.max(HOUR, (steps[Math.floor(steps.length / 2)] || 0) * 3);
}

/** Stretches with no record at all. */
function gaps(passes, runs, scale) {
  const limit = gapOf(passes);
  const seen = [...passes.map((p) => [Date.parse(p.startedAt), Date.parse(p.startedAt)]), ...runs.map((r) => [r.from, r.to])].sort((a, b) => a[0] - b[0]);
  const out = [];
  let end = scale.from;
  for (const [from, to] of seen) {
    if (from - end > limit && end < scale.to) out.push([Math.max(end, scale.from), Math.min(from, scale.to)]);
    end = Math.max(end, to);
  }
  if (scale.to - end > limit) out.push([Math.max(end, scale.from), scale.to]);
  return out.filter(([from, to]) => to > from);
}

const passClass = (result) => (result === 'idle-empty' ? 'idle' : BAD_PASS.has(result) ? (result === 'stalled' ? 'stalled' : 'bad') : result === 'waiting' ? 'waiting' : 'progress');

/** Where passes are closer than a few pixels, the worst of each few pixels speaks for them. */
const WORST = ['idle', 'waiting', 'progress', 'bad', 'stalled'];

function thinned(passes, scale) {
  const each = (scale.now / Math.max(1, passes.length));
  if (each >= 4) return passes.map((pass) => ({ ...pass, at: Date.parse(pass.startedAt), kind: passClass(pass.result), count: 1 }));
  const slice = ((scale.to - scale.from) / scale.now) * 5;
  const cells = new Map();
  for (const pass of passes) {
    const at = Date.parse(pass.startedAt);
    const key = Math.floor(at / slice);
    const kind = passClass(pass.result);
    const cell = cells.get(key);
    if (!cell) cells.set(key, { ...pass, at, kind, count: 1 });
    else {
      cell.count++;
      cell.started += pass.started;
      if (WORST.indexOf(kind) > WORST.indexOf(cell.kind)) Object.assign(cell, { kind, because: pass.because });
    }
  }
  return [...cells.values()];
}

/** Neighbouring passes of one kind are drawn as one band. */
function passStrip(passes, y, scale, now) {
  const limit = gapOf(passes);
  const bands = [];
  const cells = thinned(passes, scale);
  cells.forEach((cell, i) => {
    const { at, kind, count } = cell;
    const next = cells[i + 1] ? cells[i + 1].at : Math.min(scale.to, at + limit / 3);
    const to = Math.min(next, at + limit);
    const last = bands.at(-1);
    if (last && last.kind === kind && at - last.to < limit) Object.assign(last, { to, count: last.count + count, started: last.started + cell.started, because: cell.because });
    else bands.push({ kind, at, to, count, started: cell.started, because: cell.because, id: cell.id });
  });
  const words = { idle: 'idle', progress: 'with progress', waiting: 'waiting', stalled: 'stalled', bad: 'blocked or breach' };
  return bands.filter((b) => b.to > scale.from && b.at < scale.to && (!open.trouble || b.kind === 'stalled' || b.kind === 'bad')).map((b) => {
    const x = Math.max(0, scale.x(b.at));
    const width = Math.max(b.kind === 'bad' ? 2.5 : 1, Math.min(scale.now, scale.x(b.to)) - x - 0.7);
    const thin = b.kind === 'idle';
    const tip = `${b.count} pass${b.count === 1 ? '' : 'es'} ${words[b.kind]}, ${stamp(b.at, now)}${b.count > 1 ? `, over ${span(b.to - b.at)}` : ''}${b.started ? `, ${b.started} run${b.started === 1 ? '' : 's'} started` : ''}${b.because && b.because !== words[b.kind] ? `: ${b.because}` : ''}`;
    const label = b.kind === 'stalled' && width > 110 ? `stalled ${b.count} passes, ${span(b.to - b.at)}` : b.kind === 'stalled' && width > 44 ? `stalled ${b.count}` : '';
    return s('g', { 'data-key': b.id, 'data-tip': tip },
      s('rect', { class: `t-pass p-${b.kind}`, x, y: y + (thin ? 6 : 0), width, height: thin ? 2 : b.kind === 'stalled' ? 14 : 8 }),
      label ? s('text', { class: 't-stall-word', x: x + width / 2, y: y + 11 }, label) : null);
  });
}

/* ---------------------------------------------------------------- one project */

function group(project, index, history, scale, now, stacked) {
  const record = history.projects.find((p) => p.id === project.id) || { runs: [], passes: [] };
  const opened = open.opened.has(project.id);
  const all = record.runs.map((run) => {
    const from = Date.parse(run.startedAt);
    const to = run.endedAt ? Date.parse(run.endedAt) : run.end === 'running' ? now : from;
    return { ...run, from, to };
  }).filter((run) => run.to >= scale.from && run.from <= scale.to).sort((a, b) => a.from - b.from);
  const runs = all.filter((run) => kept(project, run)).map((run) => {
    const x = Math.max(0, scale.x(run.from));
    return { ...run, x, w: Math.max(THIN, Math.min(scale.now, scale.x(run.to)) - x) };
  });
  const lengths = runs.map((r) => scale.x(r.to) - scale.x(r.from)).sort((a, b) => a - b);
  const dense = runs.length > 12 && (lengths[Math.floor(lengths.length / 2)] ?? 0) < THIN;

  const lanes = [];
  if (opened) {
    for (const stage of [...STAGES, 'other']) {
      const here = runs.filter((r) => (r.stage || 'other') === stage);
      if (here.length) lanes.push({ stage, runs: dense ? here : pack(here, 3, 1) });
    }
  } else lanes.push({ runs: dense ? runs : pack(runs, 5, 1) });

  let y = 4;
  const marks = [];
  const names = [];
  const current = open.focus.get(project.id);
  const newest = runs.at(-1)?.id;
  for (const lane of lanes) {
    const height = dense ? (opened ? ROW + 8 : ROW * 3) : Math.max(1, ...lane.runs.map((r) => r.row + 1)) * ROW;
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
  const height = passY + 18;
  const next = project.loop.nextPassAt ? Date.parse(project.loop.nextPassAt) : undefined;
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
      passStrip(record.passes, passY, scale, now),
      nextX ? s('path', { class: 't-next', d: `M${nextX} ${passY}l5 6l-5 6`, 'data-tip': `Next pass ${next > now ? `in ${span(Math.max(MINUTE, next - now))}` : 'due'}` }) : null));
}

/* ---------------------------------------------------------------- windows */

function windowRow(window_, scale, now) {
  const height = TALL;
  const y = (percent) => height - 2 - (clamp(percent, 0, 100) / 100) * (height - 5);
  const points = window_.points.map(([at, used]) => [Date.parse(at), used]).sort((a, b) => a[0] - b[0]);
  const before = points.filter(([at]) => at < scale.from).at(-1);
  const seen = [...(before ? [[scale.from, before[1]]] : []), ...points.filter(([at]) => at >= scale.from && at <= scale.to)];
  const path = seen.map(([at, used], i) => `${i ? `H${scale.x(at)}V` : `M${scale.x(at)} `}${y(used)}`).join('');
  const last = seen.at(-1);
  const end = last ? Math.min(scale.now, scale.x(scale.to)) : 0;
  const over = last && last[1] > window_.limitPercent;
  const resets = window_.resetsAt ? Date.parse(window_.resetsAt) : undefined;
  const resetX = resets && resets > scale.from ? scale.x(resets) : undefined;
  const inRoom = resetX !== undefined && resetX <= scale.width - 2;
  const name = `${PROVIDERS[window_.provider]} ${windowName(window_.kind)}`;
  const words = `${name}: ${last ? `${Math.round(last[1])}% used` : 'no reading in this stretch'}, limit ${Math.round(window_.limitPercent)}%${resets ? `, resets ${stamp(resets, now)}` : ''}`;
  return h('section', { class: 't-window', 'data-key': `${window_.provider}-${window_.subscription}-${window_.kind}`, 'aria-label': words },
    h('p', { class: 't-label', 'data-key': 'label' }, glyph(window_.provider, 12), h('span', null, windowName(window_.kind)), h('b', { class: over ? 'over' : '' }, last ? `${Math.round(last[1])}%` : '–')),
    s('svg', { class: 't-chart', 'data-key': 'chart', width: scale.width, height, role: 'img', 'aria-label': words, 'data-tip': words },
      grid(scale, height),
      path ? [s('path', { class: 't-area', d: `${path}H${end}V${height}H${scale.x(seen[0][0])}Z` }), s('path', { class: 't-step', d: `${path}H${end}` })] : null,
      s('line', { class: `t-limit${over ? ' over' : ''}`, x1: 0, x2: scale.width, y1: y(window_.limitPercent), y2: y(window_.limitPercent) }),
      inRoom ? s('line', { class: 't-reset', x1: resetX, x2: resetX, y1: 2, y2: height }) : null,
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

const legend = () => h('p', { class: 't-legend', 'data-key': 'legend' },
  ['confirmed', 'unconfirmed', 'stopped', 'lost', 'uncertain', 'running'].map((end) => h('span', { 'data-key': end }, h('i', { class: `past ${end}`, 'aria-hidden': 'true' }), END_WORDS[end])),
  h('span', null, h('i', { class: 'key-pass' }), 'pass with progress'), h('span', null, h('i', { class: 'key-pass p-idle' }), 'idle'), h('span', null, h('i', { class: 'key-pass p-waiting' }), 'waiting'),
  h('span', null, h('i', { class: 'key-pass p-stalled' }), 'stalled or blocked'), h('span', null, h('i', { class: 'key-gap' }), 'no record'));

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
  const room = window.innerHeight;
  ROW = clamp(Math.round(room / 34), 20, 32);
  BAR = ROW - 4;
  TALL = clamp(Math.round(room / 17), 34, 68);
  const windows = [...history.windows].sort((a, b) => `${a.provider}${a.subscription}${a.kind}`.localeCompare(`${b.provider}${b.subscription}${b.kind}`));
  return [
    h('div', { class: 't-top', 'data-key': 'top' }, ranges, filters(picture, history, stacked)),
    open.error ? h('p', { class: 'view-note bad', 'data-key': 'error', role: 'status' }, `The history could not be read again: ${open.error}. What is shown ends ${age(ctx.now() - Date.parse(history.to))} ago.`) : null,
    h('div', { class: `t-body${stacked ? ' stacked' : ''}`, 'data-key': 'body', style: { '--t-label': `${label}px` } },
      h('div', { class: 't-axis-row', 'data-key': 'axis' }, stacked ? null : h('span'), axis(scale)),
      projects.map(([p, i]) => group(p, i, history, scale, now, stacked)),
      windows.length ? h('div', { class: 't-windows', 'data-key': 'windows' }, windows.map((w) => windowRow(w, scale, now))) : null),
    legend(),
  ];
}
