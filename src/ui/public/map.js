/*
 * The map: one line per project across the nine stages. It places what the
 * server said is where; it decides nothing about what anything means.
 */
import { age, clamp, clock, h, HOUR, initial, MINUTE, s, since, span } from './draw.js';
import { askWords, capsuleFace, flagFace, foldedMark, itemNumber, passStrip, runName, runTimes, runWord, spinner, splitRuns } from './marks.js';

export const lineClass = (index) => `l${index % 6}`;
export const NARROW = 700;

const STAGES = ['shape', 'assess', 'sweep', 'review', 'fix', 'merge', 'close', 'release', 'verify'];
const HEAD = 36;
const MIN_LANE = 124;
/** The height a run takes under its station: with a word below it, and without. */
const WORD_ROW = 60;
const RUN_ROW = 36;

export const bullet = (project, index) => h('span', { class: `bullet ${lineClass(index)}`, 'aria-hidden': 'true' }, initial(project.name));

/** The oldest wait anywhere, which gets the tallest flag and the header's count. */
export function oldestWaiting(projects) {
  let found;
  for (const project of projects) {
    const at = project.waiting.oldestAt;
    if (at && (!found || at < found.at)) found = { at, project, ref: project.waiting.oldestRef };
  }
  return found;
}

/* ---------------------------------------------------------------- words for one line */

function loopLine(project, now) {
  if (project.records === 'reading') return { text: 'reading records…' };
  const { loop } = project;
  if (loop.state === 'in-pass') return { text: `pass running${loop.passStartedAt ? ` ${span(now - Date.parse(loop.passStartedAt))}` : ''}`, on: true };
  if (loop.state === 'not-armed') return { text: 'loop not armed' };
  if (loop.state === 'unknown') return { text: 'loop: not known now' };
  const last = loop.lastPass ? `last pass ${age(now - Date.parse(loop.lastPass.endedAt))} ago` : undefined;
  if (loop.state === 'off') return { text: 'loop not running', after: last, off: true };
  // A loop that says nothing of the pass it is planning leaves its next start in the past.
  if (loop.nextPassAt) return { text: Date.parse(loop.nextPassAt) > now ? `next pass ${span(Math.max(Date.parse(loop.nextPassAt) - now, MINUTE))}` : 'pass due' };
  return { text: last || 'no pass yet' };
}

function storeLine(project, now) {
  const { store } = project;
  const passed = store.readAt ? now - Date.parse(store.readAt) : undefined;
  const read = passed === undefined ? undefined : passed < MINUTE ? 'read just now' : `read ${age(passed)} ago`;
  if (store.state === 'none') return { text: store.refreshing ? 'first read under way' : 'store never read' };
  if (store.state === 'failed') return { text: store.readAt ? `offline, last read ${clock(store.readAt)}` : 'offline, never read', bad: true, tip: store.error };
  if (store.state === 'saved') return { text: `saved copy${read ? `, ${read}` : ''}` };
  return { text: read || 'read', quiet: true };
}

export const stallWords = (stall) => `stalled ${stall.passes} pass${stall.passes === 1 ? '' : 'es'}, ${stall.stages.join(' and ')}`;

function stripLabel(project) {
  const counts = {};
  for (const pass of project.passes) counts[pass.result] = (counts[pass.result] || 0) + 1;
  const words = Object.entries(counts).map(([result, n]) => `${n} ${result === 'idle-empty' ? 'idle' : result}`).join(', ');
  return project.passes.length ? `Last ${project.passes.length} passes: ${words}` : 'No pass recorded yet';
}

const quietLine = (project) => project.store.state !== 'none' && project.records === 'ready' && !project.waiting.count && !project.otherRuns.length && !project.loop.stall
  && project.stations.every((st) => !st.runs.length && !st.queued.length && !st.blocked.length);

/* ---------------------------------------------------------------- the line's head */

export function otherRuns(project, index, now) {
  if (!project.otherRuns.length) return null;
  const { shown, folded } = splitRuns(project.otherRuns);
  return h('span', { class: 'siding' },
    h('span', { class: `siding-label ${lineClass(index)}`, 'data-tip': 'Runs no stage claims, such as an approved task or a CI repair' }, 'other'),
    shown.map((run) => h('button', {
      class: `cap small ${run.state}`, type: 'button', 'data-key': `run-${run.id}`, 'data-act': 'run', 'data-project': project.id, 'data-run': run.id,
      'aria-label': runName(run, now), 'data-tip': run.title || runName(run, now),
    }, capsuleFace(run, now))),
    folded.map((mark) => foldedMark(project, 'other', mark)));
}

export function faultFlag(project, now) {
  const faults = project.faults;
  if (!faults) return null;
  const wait = since(faults.oldestAt, now);
  return h('button', {
    class: 'chip-flag', type: 'button', 'data-key': `fault-${project.id}`, 'data-act': 'pile', 'data-project': project.id, 'data-at': 'faults',
    'aria-label': `${faults.count} fault notice${faults.count === 1 ? '' : 's'} on ${project.name}${wait ? `, oldest ${wait}` : ''}. Read`,
    'data-tip': faults.title || 'Fault notices the loop opened',
  }, 'Fault', faults.count > 1 ? h('b', { class: 'flag-count' }, faults.count) : null, wait ? h('span', { class: 'flag-age' }, wait) : null);
}

export function headRows(project, index, now, { strip, width, compact, link = true } = {}) {
  const loop = loopLine(project, now);
  const store = storeLine(project, now);
  const stall = project.loop.stall;
  return [
    h('div', { class: 'name-row', 'data-key': 'name' },
      bullet(project, index), h('h2', { dir: 'auto', 'data-tip': link ? `Open ${project.repo}` : project.repo },
        link ? h('button', { class: 'project-link', type: 'button', 'data-key': `open-${project.id}`, 'data-go': `project/${encodeURIComponent(project.id)}`, 'aria-label': `Open project ${project.name}` }, project.name) : project.name),
      project.records === 'reading' ? spinner('Reading the records') : project.store.refreshing ? spinner('Reading the store now') : null),
    strip ? passStrip(project.passes, width, compact ? 24 : 34, { label: stripLabel(project), key: 'strip' }) : null,
    stall ? h('p', { class: 'stall-line', 'data-key': 'stall', 'data-tip': stall.because }, stallWords(stall)) : null,
    h('p', { class: `loop-line${loop.off ? ' off' : ''}`, 'data-key': 'loop', 'data-tip': project.loop.lastPass?.because },
      loop.on ? h('i', { class: 'live-dot', 'aria-hidden': 'true' }) : null, loop.text, loop.after && !compact ? ` · ${loop.after}` : ''),
    h('p', { class: `store-line${store.bad ? ' bad' : ''}`, 'data-key': 'store', 'data-tip': store.tip }, store.text),
    project.faults || project.otherRuns.length
      ? h('div', { class: 'head-extras', 'data-key': 'extras' }, faultFlag(project, now), otherRuns(project, index, now)) : null,
  ];
}

/* ---------------------------------------------------------------- what hangs below a station */

/**
 * Everything under one station, placed from the track downward. Returns the
 * nodes and how deep they go, so the lane can give the track the room it needs.
 */
function underStation(project, index, st, i, geo, ty, now, ctx) {
  const { X, col, W } = geo;
  const x = X(i);
  const out = [];
  let y = ty + 19;
  const key = (name) => `${name}-${project.id}-${st.stage}`;

  const compact = col < 100;
  const width = compact ? Math.min(col - 2, 74) : Math.min(94, col - 10);
  const { shown: runs, folded } = splitRuns(st.runs);
  let cy = ty;
  runs.forEach((run) => {
    const times = runTimes(run, now);
    // A narrow column says it shorter: the hint and the panel have the rest.
    const over = times.over && (col < 68 ? `+${span(times.elapsed - times.usual)}` : compact ? times.over.replace(' usual', '') : times.over);
    const state = runWord(run, times);
    const word = (col < 68 && times.quiet ? 'quiet' : state) || over;
    out.push(h('button', {
      class: `cap on-line ${run.state}${compact ? ' tight' : ''}${col < 68 ? ' tiny' : ''}`, type: 'button', 'data-key': `run-${run.id}`, 'data-act': 'run', 'data-project': project.id, 'data-run': run.id,
      style: { left: x - width / 2, top: cy - 15, width },
      'aria-label': runName(run, now), 'data-tip': [run.ref && itemNumber(run.ref), run.doing || run.title || runName(run, now)].filter(Boolean).join(' · '),
    }, capsuleFace(run, now)));
    if (word) out.push(h('span', { class: `tag ${times.over && !state ? 'run-over' : run.state}`, 'data-key': `word-${run.id}`, style: { left: x, top: cy + 19 } }, word));
    y = cy + 19 + (word ? 19 : 0);
    cy += word ? WORD_ROW : RUN_ROW;
  });
  for (const mark of folded) {
    out.push(foldedMark(project, st.stage, mark, { 'data-on-line': 'true', style: { left: x, top: y, 'max-width': col - 2 } }));
    y += col < 92 ? 34 : 23;
  }
  if (st.paused) {
    out.push(h('span', { class: 'paused-tag', 'data-key': key('paused'), style: { left: x, top: y }, 'data-tip': `Paused by ${st.paused.by}` }, 'paused'));
    y += 21;
  }
  if (st.queued.length) {
    const room = clamp(Math.floor((col - 22) / 14), 2, 5);
    out.push(h('button', {
      class: 'queue', type: 'button', 'data-key': key('queue'), 'data-act': 'station', 'data-project': project.id, 'data-stage': st.stage,
      style: { left: x, top: y - 1 },
      'aria-label': `${st.queued.length} queued at ${st.stage} on ${project.name}`,
      'data-tip': `Queued at ${st.stage}: ${st.queued.slice(0, 8).join(', ')}${st.queued.length > 8 ? '…' : ''}`,
    },
    h('span', { class: 'queue-row' }, st.queued.slice(0, room).map(() => h('i')), st.queued.length > room ? h('b', null, `+${st.queued.length - room}`) : null)));
    y += 21;
  }
  if (st.held && st.pile) {
    out.push(h('button', {
      class: 'chip-flag held', type: 'button', 'data-key': key('held'), 'data-act': 'pile', 'data-project': project.id, 'data-at': 'held', 'data-stage': st.stage,
      style: { left: x, top: y + 2 }, 'aria-label': `${st.held.count} held by you at ${st.stage} on ${project.name}`,
      'data-tip': st.held.title || 'Holds you placed',
    }, 'Held', st.held.count > 1 ? h('b', { class: 'flag-count' }, st.held.count) : null));
    y += 28;
  }
  if (st.blocked.length) {
    const [first] = st.blocked;
    const bx = x + col * 0.5;
    out.push(h('button', {
      class: 'barrier', type: 'button', 'data-key': key('barrier'), 'data-act': 'station', 'data-project': project.id, 'data-stage': st.stage,
      style: { left: bx, top: ty },
      'aria-label': `${st.blocked.length} blocked at ${st.stage} on ${project.name}: ${first.ref} ${first.reason}`,
      'data-tip': `${first.ref} blocked: ${first.reason}`,
    }, h('i')));
    const room = Math.min(col * 2, W - (x - 14) - 8);
    out.push(h('span', { class: 'blocked-why', 'data-key': key('why'), style: { left: x - 14, top: y, 'max-width': room }, 'data-tip': `${first.ref} blocked: ${first.reason}` },
      `${st.blocked.length > 1 ? `${st.blocked.length} blocked` : itemNumber(first.ref)}: ${first.reason}`));
    y += 19;
  }
  if (!project.stations.some((other) => other.pile || other.held) && ctx.quiet) y = Math.max(y, ty + 24);
  return { nodes: out, depth: y - ty };
}

/* ---------------------------------------------------------------- flags */

function flagPlan({ pile }, words, room, above) {
  const width = Math.min(room, words.verb.length > 9 ? 184 : above > 250 ? 168 : 132);
  const count = pile.count > 1 ? 32 : 0;
  // A tall lane has room for larger flags and titles.
  const large = above >= 230 && width >= Math.max(124, words.verb.length * 10.2 + count + 18);
  const fits = (letter, extra) => width >= words.verb.length * letter + count + extra;
  const shape = large || (above >= 140 && fits(8.6, 18)) ? 'big' : fits(7.6, 40) ? 'slim' : 'tiny';
  const head = large ? 56 : shape === 'big' ? 46 : shape === 'slim' ? 27 : 38;
  const lines = pile.count === 1 && pile.title && width >= 76 ? clamp(Math.floor((above - head - 34) / 16), 0, 3) : 0;
  return { width, shape, large, head, lines, height: head + (lines ? lines * (large ? 18 : 16) + 4 : 0) };
}

/** How far up its stem a flag sits: the log of the wait, the oldest of all at the top. */
function rise(wait, longest) {
  if (wait === undefined) return 0;
  if (wait >= longest) return 1;
  const floor = 30 * MINUTE;
  return clamp(Math.log(Math.max(wait, floor) / floor) / Math.log(Math.max(longest, 4 * HOUR) / floor), 0, 0.8);
}

function flags(project, index, geo, top, ty, now, ctx) {
  const { X, W } = geo;
  const svg = [];
  const html = [];
  const stations = project.stations;
  const flagged = (i) => stations[i]?.pile || stations[i]?.held;
  const after = (i) => {
    let next = i + 1;
    while (next < stations.length && !flagged(next)) next++;
    return next;
  };
  const roomTo = (i, x) => (i < stations.length ? X(i) - 7 : W - 5) - x + 1.5;
  /** The flag that has to stay under the one reaching across it. */
  let under;
  stations.forEach((st, i) => {
    const pile = st.pile || st.held;
    if (!pile) return;
    const heldOnly = !st.pile;
    const x = X(i);
    const next = after(i);
    const above = under?.at === i ? under.above : ty - top;
    const words = heldOnly ? { verb: 'Held' } : askWords(pile.ask);
    const oldest = !heldOnly && pile.oldestAt !== undefined && pile.oldestAt === ctx.oldestAt;
    let plan = flagPlan({ pile }, words, roomTo(next, x), above);
    // The oldest wait is never the small flag: where its neighbour crowds it, it reaches across and the neighbour sits lower.
    if (oldest && next < stations.length && plan.width < 110) {
      const wide = flagPlan({ pile }, words, roomTo(after(next), x), above);
      const left = above - wide.height - 16;
      if (left >= 92) {
        plan = wide;
        under = { at: next, above: left };
      }
    }
    const min = plan.height + 20;
    const max = Math.max(min, above - (pile.count > 1 ? 14 : 7));
    const wait = pile.oldestAt ? now - Date.parse(pile.oldestAt) : undefined;
    const off = min + rise(wait, ctx.longest) * (max - min);
    const waited = wait === undefined ? undefined : age(wait);
    const selected = ctx.selected?.project === project.id && ctx.selected.stage === st.stage && (ctx.selected.at === 'held') === heldOnly;
    svg.push(s('line', { class: `stem${heldOnly ? ' held' : ''}`, x1: x, x2: x, y1: ty - 9, y2: ty - off + 2 }));
    html.push(h('button', {
      class: `flag${plan.width < 58 ? ' pinched' : ''}${plan.large ? ' large' : ''}${heldOnly ? ' held' : ''}${pile.count > 1 ? ' stack' : ''}${oldest ? ' oldest' : ''}${selected ? ' selected' : ''}`,
      type: 'button', 'data-key': `flag-${project.id}-${st.stage}`, 'data-act': 'pile', 'data-project': project.id, 'data-stage': st.stage,
      'data-at': heldOnly ? 'held' : 'pile',
      style: { left: x - 1.5, top: ty - off, width: plan.width },
      'aria-label': `${words.verb}: ${pile.count === 1 ? `${pile.refs[0]}${pile.title ? ` ${pile.title}` : ''}` : `${pile.count} items`} at ${st.stage} on ${project.name}${waited ? `, waiting ${waited}` : ''}${oldest ? ', the oldest wait' : ''}`,
      'data-tip': pile.count === 1 ? `${pile.refs[0]}${pile.title ? ` ${pile.title}` : ''}` : `${pile.count} items wait here${waited ? `, the oldest ${waited}` : ''}`,
    }, flagFace({ ...words, count: pile.count, wait: waited, oldest, title: pile.title, shape: plan.shape, titleLines: plan.lines, width: plan.width })));
  });
  return { svg, html };
}

/* ---------------------------------------------------------------- one lane */

/** How far a line's marks hang below its track. */
const depthOf = (project, index, geo, now, ctx) => Math.max(0, ...project.stations.map((st, i) => underStation(project, index, st, i, geo, 0, now, ctx).depth)) + 10;

/** The lines share the height; one with much hanging under it takes what it needs from the others. */
function share(needs, height) {
  const tall = new Set();
  for (;;) {
    const taken = needs.reduce((sum, need, i) => sum + (tall.has(i) ? need : 0), 0);
    const even = Math.max(MIN_LANE, (height - taken) / Math.max(1, needs.length - tall.size));
    const more = needs.findIndex((need, i) => !tall.has(i) && need > even);
    if (more < 0) return needs.map((need, i) => (tall.has(i) ? need : even));
    tall.add(more);
  }
}

const WIDE_STRIP = 440;
const STEM = 300;

function lane(project, index, geo, top, height, now, ctx) {
  const { X, col, LW, W } = geo;
  const svg = [];
  const html = [];
  const stations = project.stations;
  const tall = height >= WIDE_STRIP;
  const compact = height < 190;
  const laneGeo = geo;
  const quiet = quietLine(project);
  const laneCtx = { ...ctx, quiet };

  // The track sits where what hangs under it leaves room.
  const depth = depthOf(project, index, laneGeo, now, laneCtx);
  const rest = quiet ? height * 0.5 : tall ? height * 0.4 : clamp(height * 0.27, 52, 104);
  const low = top + height - clamp(Math.max(rest, depth), 46, height - 66);
  // Past a point a longer stem says nothing more: a very tall lane shares the spare room above and below.
  const spare = Math.max(0, low - top - STEM);
  const ty = Math.round(low - spare * 0.5);
  const roof = top + Math.round(spare * 0.5);

  const unread = project.records === 'reading' || project.store.state === 'none';
  // A line with no loop armed for it is drawn pale: nothing runs there by itself.
  const state = `${lineClass(index)}${project.store.state === 'failed' ? ' stale' : ''}${unread ? ' unread' : ''}${project.loop.state === 'not-armed' ? ' unarmed' : ''}`;
  const depot = X(0) - col * 0.45;
  const beyond = stations.findIndex((st) => st.beyondStop);
  const stopX = beyond < 0 ? undefined : beyond === 0 ? depot + 8 : (X(beyond - 1) + X(beyond)) / 2 + 4;
  const endX = X(stations.length - 1) + Math.min(28, col * 0.3);
  const group = [];
  group.push(s('rect', { class: 'depot', x: depot - 5, y: ty - 12, width: 10, height: 24, rx: 3 }));
  group.push(s('line', { class: 'track', x1: depot, y1: ty, x2: stopX === undefined ? endX : stopX - 4, y2: ty }));
  if (stopX !== undefined) group.push(s('line', { class: 'track past', x1: stopX + 5, y1: ty, x2: endX, y2: ty }));
  for (const stage of project.loop.stall?.stages || []) {
    const i = stations.findIndex((st) => st.stage === stage);
    if (i >= 0) group.push(s('line', { class: 'stall-track', x1: X(i) - col * 0.42, x2: X(i) + col * 0.42, y1: ty, y2: ty }));
  }
  // Runs beyond the first at a station take a siding off the line.
  stations.forEach((st, i) => {
    let y = 0;
    const runs = splitRuns(st.runs).shown;
    runs.slice(1).forEach((_, n) => {
      const above = runTimes(runs[n], now);
      y += runWord(runs[n], above) || above.over ? WORD_ROW : RUN_ROW;
      const b = col * 0.3;
      const from = X(i) - col * 0.62;
      group.push(s('path', { class: 'siding-track', d: `M${from} ${ty}C${from + b * 0.5} ${ty} ${from + b * 0.4} ${ty + y} ${from + b} ${ty + y}L${X(i)} ${ty + y}` }));
    });
  });
  svg.push(s('g', { class: state }, group));
  if (stopX !== undefined) {
    svg.push(s('g', { class: 'buffer' },
      s('path', { d: `M${stopX - 10} ${ty - 9}h8M${stopX - 10} ${ty + 9}h8` }),
      s('rect', { x: stopX - 3.5, y: ty - 16, width: 7, height: 32, rx: 1.5 })));
    html.push(h('span', {
      class: 'hit stop-hit', role: 'img', tabindex: 0, 'data-key': `stop-${project.id}`, style: { left: stopX - 10, top: ty - 16 },
      'aria-label': `Stop-line on ${project.name}`,
      'data-tip': project.stopAfter ? `Stop-line: the loop goes as far as ${project.stopAfter}, past it is yours` : 'Stop-line: past it is yours',
    }));
  }

  // A very tall lane draws the passes wide under the line; otherwise the head keeps them small.
  const under = ty + Math.max(depth, 70) + 22;
  const underRoom = top + height - under - 36;
  const wide = tall && project.passes.length > 0 && underRoom > 30;

  // The head: name, passes, and how the loop and the store are doing.
  const headWidth = LW - 24;
  const others = splitRuns(project.otherRuns);
  // What no stage claims wraps: about two capsules to a row, and a folded mark on its own.
  const extra = (project.faults || project.otherRuns.length ? 30 : 0) + 26 * Math.max(0, Math.ceil(others.shown.length / 2) - 1) + (others.shown.length ? 26 * others.folded.length : 0);
  const headHeight = 30 + (wide ? 0 : compact ? 27 : 41) + (project.loop.stall ? (compact ? 20 : 23) : 0) + 44 + extra;
  const headTop = clamp(ty - 15, top + 4, Math.max(top + 4, top + height - headHeight - 4));
  html.push(h('div', {
    class: `line-head ${state}${compact ? ' compact' : ''}`, 'data-key': `head-${project.id}`, style: { left: 14, top: headTop, width: headWidth },
  }, headRows(project, index, now, { strip: !wide, width: headWidth - 8, compact })));

  const lifted = flags(project, index, laneGeo, quiet ? top : roof, ty, now, ctx);
  svg.push(s('g', { class: state }, lifted.svg));

  stations.forEach((st, i) => {
    const x = X(i);
    const passing = project.loop.state === 'in-pass' && project.loop.stagesNow.includes(st.stage);
    const selected = ctx.selected?.project === project.id && ctx.selected.stage === st.stage;
    const flag = st.pile ? ' flagged' : st.held ? ' flagged held' : '';
    const covered = splitRuns(st.runs).shown.length ? ' covered' : '';
    html.push(h('button', {
      class: `station ${state}${st.beyondStop ? ' beyond' : ''}${st.paused ? ' paused' : ''}${passing ? ' passing' : ''}${selected ? ' selected' : ''}${flag}${covered}`,
      type: 'button', 'data-key': `station-${project.id}-${st.stage}`, 'data-act': 'station', 'data-project': project.id, 'data-stage': st.stage,
      style: { left: x, top: ty, width: covered ? Math.min(col - 2, 108) : undefined },
      'aria-label': `${st.stage} on ${project.name}${st.paused ? ', paused' : ''}${passing ? ', the pass is here' : ''}`,
      'data-tip': st.paused ? `${st.stage} is paused: nothing new starts here` : `${st.stage}: ${st.does}${st.beyondStop ? ' (past the stop-line)' : ''}`,
    }, h('i')));
    html.push(...underStation(project, index, st, i, laneGeo, ty, now, laneCtx).nodes);
  });
  html.push(...lifted.html);

  if (wide) {
    const left = X(0) - col * 0.3;
    const width = X(stations.length - 1) + col * 0.3 - left;
    html.push(h('div', { class: `wide-strip ${state}`, 'data-key': `wide-${project.id}`, style: { left, top: under + Math.max(0, underRoom - 120) * 0.35 } },
      h('p', null, `last ${project.passes.length} passes`),
      passStrip(project.passes, width, Math.min(120, underRoom), { label: stripLabel(project), key: 'strip' })));
  }
  // Records being read are said at the line's head: flags from the saved board may stand where this word goes.
  if (quiet || project.store.state === 'none') {
    const words = project.store.state === 'none' ? 'store not read yet' : 'all quiet';
    // Over the working part of the line, where the eye looks for flags.
    html.push(h('p', { class: 'lane-word', 'data-key': `word-${project.id}`, style: { left: (depot + (stopX ?? endX)) / 2, top: ty - 42 } }, words));
  }
  if (top > HEAD) svg.push(s('line', { class: 'lane-rule', x1: 14, x2: W, y1: top + 0.5, y2: top + 0.5 }));
  return { svg, html };
}

/* ---------------------------------------------------------------- the whole map */

export function geometry(width) {
  const LW = clamp(width * 0.19, 168, 232);
  const col = (width - LW - 6) / 9.42;
  return { W: width, LW, col, X: (i) => LW + (i + 0.45) * col };
}

export function drawMap({ width, height, projects, now, selected, offset = 0 }) {
  if (!projects.length) return [emptyMap()];
  const geo = geometry(width);
  const { X, col } = geo;
  const oldest = oldestWaiting(projects);
  const ctx = { selected, oldestAt: oldest?.at, longest: oldest ? now - Date.parse(oldest.at) : HOUR };
  const needs = projects.map((project, index) => Math.max(MIN_LANE, depthOf(project, index, geo, now, ctx) + 66));
  const heights = share(needs, height - HEAD);
  const total = HEAD + heights.reduce((sum, h_) => sum + h_, 0);
  const svg = [];
  const html = [];
  STAGES.forEach((stage, i) => {
    const beyond = projects.every((p) => p.stations[i]?.beyondStop);
    svg.push(s('line', { class: 'stage-rule', x1: X(i), x2: X(i), y1: HEAD - 4, y2: total - 6 }));
    html.push(h('p', { class: `stage-name${beyond ? ' beyond' : ''}${col < 64 ? ' narrow' : ''}`, 'data-key': `name-${stage}`, style: { left: X(i) } }, stage));
  });
  let top = HEAD;
  projects.forEach((project, index) => {
    // `offset` keeps a line's own colour when it is drawn without the others.
    const drawn = lane(project, index + offset, geo, top, heights[index], now, ctx);
    top += heights[index];
    svg.push(...drawn.svg);
    html.push(...drawn.html);
  });
  return [s('svg', { class: 'tracks', 'data-key': 'tracks', width, height: total, 'aria-hidden': 'true' }, svg), ...html];
}

function emptyMap() {
  return h('div', { class: 'no-projects', 'data-key': 'none' },
    s('svg', { class: 'ghost-lines', viewBox: '0 0 420 90', width: 420, height: 90, 'aria-hidden': 'true' },
      [26, 66].map((y) => [s('line', { x1: 10, x2: 410, y1: y, y2: y }), [50, 130, 210, 290, 370].map((x) => s('circle', { cx: x, cy: y, r: 7 }))])),
    h('h2', null, 'No project yet'),
    h('p', null, 'Arm a loop, or start the console on a repository:'),
    h('code', null, 'agentsys ui --repo <path>'));
}
