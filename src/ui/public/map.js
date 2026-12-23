/*
 * The map: one line per project across the nine stages. It places what the
 * server said is where; it decides nothing about what anything means.
 */
import { age, clamp, clock, clockDay, h, HOUR, initial, MINUTE, s, since, span } from './draw.js';
import { askWords, capsuleFace, flagFace, foldedMark, itemNumber, passStrip, runName, runTimes, runWord, spinner, splitRuns, STAGES } from './marks.js';

export const lineClass = (index) => `l${index % 6}`;
export const NARROW = 700;

const HEAD = 36;
const MIN_LANE = 124;
/** The height a run takes under its station: with a word below it, and without. */
const WORD_ROW = 60;
const RUN_ROW = 36;

/** How a line looks for its loop: pale with none armed, dotted when its state cannot be told. */
export const loopClass = (project) => {
  const { state, error } = project.loop;
  // Unknown with no file to blame is the armed loops still being read, which is no fault.
  if (state === 'unknown') return error ? ' unsure' : ' unread';
  return state === 'not-armed' ? ' unarmed' : '';
};

export const bullet = (project, index) => h('span', { class: `bullet ${lineClass(index)}`, 'aria-hidden': 'true' }, initial(project.name));

/** The oldest wait anywhere, which gets the tallest flag and the header's count. */
export function oldestWaiting(projects) {
  let found;
  for (const project of projects) {
    const at = project.waiting?.oldestAt;
    if (at && (!found || at < found.at)) found = { at, project, ref: project.waiting.oldestRef };
  }
  return found;
}

/* ---------------------------------------------------------------- words for one line */

function loopLine(project, now) {
  if (project.records === 'reading') return { text: 'reading records…' };
  if (project.records === 'failed') return { text: 'run records can’t be read', tip: project.recordsError, bad: true };
  const { loop } = project;
  if (loop.state === 'in-pass') return { text: `pass running${loop.passStartedAt ? ` ${span(now - Date.parse(loop.passStartedAt))}` : ''}`, on: true };
  if (loop.state === 'not-armed') return { text: 'loop not armed' };
  if (loop.state === 'unknown') return loop.error ? { text: 'loop: not known now', tip: loop.error } : { text: 'reading the loop…' };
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
  if (store.state === 'failed') return { text: store.readAt ? `offline, last read ${clock(store.readAt)}` : 'can’t be read', bad: true, tip: store.error };
  if (store.state === 'saved') return { text: `saved copy${read ? `, ${read}` : ''}` };
  return { text: read || 'read', quiet: true };
}

/** Files left out because they are damaged: a small warning with their number; pressing it lists them. */
function damagedMark(project) {
  const n = project.damaged?.length;
  if (!n) return null;
  // The console names five at most.
  const count = n < 5 ? String(n) : '5+';
  const words = `${count} damaged file${n === 1 ? '' : 's'} left out on ${project.name}`;
  return h('button', { class: 'damaged-mark', type: 'button', 'data-key': `damaged-${project.id}`, 'data-act': 'station', 'data-project': project.id, 'data-stage': 'damaged', 'aria-label': `${words}. List them`, 'data-tip': words },
    s('svg', { width: 14, height: 13, viewBox: '0 0 14 13', 'aria-hidden': 'true' }, s('path', { d: 'M7 1 13 12H1Z M7 5v3.5 M7 10v.5' })), count);
}

export const stallWords = (stall) => `stalled ${stall.passes} pass${stall.passes === 1 ? '' : 'es'}, ${stall.stages.join(' and ')}`;

function stripLabel(project) {
  const counts = {};
  for (const pass of project.passes) counts[pass.result] = (counts[pass.result] || 0) + 1;
  const words = Object.entries(counts).map(([result, n]) => `${n} ${result === 'idle-empty' ? 'idle' : result}`).join(', ');
  return project.passes.length ? `Last ${project.passes.length} passes: ${words}` : 'No pass recorded yet';
}

/** Nothing is drawn on the line: no flag, run, queue or block. */
const emptyLine = (project) => project.store.state !== 'none' && project.records === 'ready' && project.waiting && !project.waiting.count && !project.otherRuns.length && !project.loop.stall
  && project.stations.every((st) => !st.runs.length && !st.queued.length && !st.blocked.length);

/** What an empty line can be called: quiet only when its store has just been read. */
function emptyWords(project, now) {
  if (project.store.state === 'fresh') return 'all quiet';
  return project.store.readAt ? `not known since ${clockDay(project.store.readAt, now)}` : 'not known';
}

/** A line whose reason is more than its words: reached by keyboard, and named with it. */
export const reason = (why, words) => (why ? { 'data-tip': why, tabindex: 0, role: 'note', 'aria-label': `${words}: ${why}` } : {});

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
      project.records === 'reading' ? spinner('Reading the records') : project.store.refreshing ? spinner('Reading the store now') : null,
      damagedMark(project)),
    strip ? passStrip(project.passes, width, compact ? 24 : 34, { label: stripLabel(project), key: 'strip' }) : null,
    stall ? h('p', { class: 'stall-line', 'data-key': 'stall', ...reason(stall.because, stallWords(stall)) }, stallWords(stall)) : null,
    h('p', { class: `loop-line${loop.off ? ' off' : ''}${loop.bad ? ' bad' : ''}`, 'data-key': 'loop', ...reason(loop.tip || project.loop.lastPass?.because, loop.text) },
      loop.on ? h('i', { class: 'live-dot', 'aria-hidden': 'true' }) : null, loop.text, loop.after && !compact ? ` · ${loop.after}` : ''),
    h('p', { class: `store-line${store.bad ? ' bad' : ''}`, 'data-key': 'store', ...reason(store.tip, store.text) }, store.text),
    project.faults || project.otherRuns.length
      ? h('div', { class: 'head-extras', 'data-key': 'extras' }, faultFlag(project, now), otherRuns(project, index, now)) : null,
  ];
}

/* ---------------------------------------------------------------- what hangs below a station */

/**
 * Everything under one station, placed from the track downward. Returns the
 * nodes, the room each takes, and where the folded marks would start.
 */
function underStation(project, index, st, i, geo, ty, now, ctx) {
  const { X, col, W } = geo;
  const x = X(i);
  const out = [];
  const boxes = [];
  const taken = (left, width, top, height) => boxes.push({ left, right: left + width, top, bottom: top + height });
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
      class: `cap on-line ${lineClass(index)} ${run.state}${compact ? ' tight' : ''}${col < 68 ? ' tiny' : ''}`, type: 'button', 'data-key': `run-${run.id}`, 'data-act': 'run', 'data-project': project.id, 'data-run': run.id,
      style: { left: x - width / 2, top: cy - 15, width },
      'aria-label': runName(run, now), 'data-tip': [run.ref && itemNumber(run.ref), run.doing || run.title || runName(run, now)].filter(Boolean).join(' · '),
    }, capsuleFace(run, now)));
    taken(x - width / 2, width, cy - 15, 30);
    if (word) {
      out.push(h('span', { class: `tag ${times.over && !state ? 'run-over' : run.state}`, 'data-key': `word-${run.id}`, style: { left: x, top: cy + 19 } }, word));
      taken(x - (word.length * 6.5) / 2, word.length * 6.5, cy + 19, 17);
    }
    y = cy + 19 + (word ? 19 : 0);
    cy += word ? WORD_ROW : RUN_ROW;
  });
  if (st.paused) {
    out.push(h('span', { class: 'paused-tag', 'data-key': key('paused'), style: { left: x, top: y }, 'data-tip': `Paused by ${st.paused.by}` }, 'paused'));
    taken(x - 25, 50, y, 19);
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
    taken(x - (room * 14 + 22) / 2, room * 14 + 22, y, 19);
    y += 21;
  }
  if (st.held && st.pile) {
    out.push(h('button', {
      class: 'chip-flag held', type: 'button', 'data-key': key('held'), 'data-act': 'pile', 'data-project': project.id, 'data-at': 'held', 'data-stage': st.stage,
      style: { left: x, top: y + 2 }, 'aria-label': `${st.held.count} held by you at ${st.stage} on ${project.name}`,
      'data-tip': st.held.title || 'Holds you placed',
    }, 'Held', st.held.count > 1 ? h('b', { class: 'flag-count' }, st.held.count) : null));
    taken(x - 34, 68, y + 2, 26);
    y += 28;
  }
  if (st.blocked.length) {
    const [first] = st.blocked;
    // Halfway to the next station; before the stop-line, which stands there, it keeps to this side of it.
    const stops = !st.beyondStop && project.stations[i + 1]?.beyondStop;
    const bx = x + col * (stops ? 0.3 : 0.5);
    out.push(h('button', {
      class: 'barrier', type: 'button', 'data-key': key('barrier'), 'data-act': 'station', 'data-project': project.id, 'data-stage': st.stage,
      style: { left: bx, top: ty },
      'aria-label': `${st.blocked.length} blocked at ${st.stage} on ${project.name}: ${first.ref} ${first.reason}`,
      'data-tip': `${first.ref} blocked: ${first.reason}`,
    }, h('i')));
    // Centred under its station, so that nobody takes it for the next one's: as wide as both sides have room for.
    const room = Math.min(col * 2, 2 * (W - x - 8), 2 * (x - X(0) + col / 2));
    const why = `${st.blocked.length > 1 ? `${st.blocked.length} blocked` : itemNumber(first.ref)}: ${first.reason}`;
    out.push(h('span', { class: 'blocked-why', 'data-key': key('why'), style: { left: x, top: y, 'max-width': room }, 'data-tip': `${first.ref} blocked: ${first.reason}` }, why));
    const wide = Math.min(room, why.length * 6.5);
    taken(x - wide / 2, wide, y, 18);
    y += 19;
  }
  if (!project.stations.some((other) => other.pile || other.held) && ctx.quiet) y = Math.max(y, ty + 24);
  return { nodes: out, boxes, folded, y };
}

/**
 * What hangs under one line. A folded mark is one line of words, often wider
 * than a narrow column, so it drops until it is clear of everything placed.
 */
function below(project, index, geo, ty, now, ctx) {
  const { X, LW, W } = geo;
  const stops = project.stations.map((st, i) => underStation(project, index, st, i, geo, ty, now, ctx));
  const boxes = stops.flatMap((stop) => stop.boxes);
  stops.forEach((stop, i) => {
    for (const mark of stop.folded) {
      const width = mark.words.length * 6 + 16;
      const centre = clamp(X(i), LW + width / 2, W - width / 2 - 2);
      const hit = (b) => b.left < centre + width / 2 && b.right > centre - width / 2 && b.top < stop.y + 21 && b.bottom > stop.y;
      while (boxes.some(hit)) stop.y += 3;
      boxes.push({ left: centre - width / 2, right: centre + width / 2, top: stop.y, bottom: stop.y + 21 });
      stop.nodes.push(foldedMark(project, project.stations[i].stage, mark, { 'data-on-line': 'true', style: { left: centre, top: stop.y } }));
      stop.y += 23;
    }
  });
  return { stops, depth: Math.max(0, ...stops.map((stop) => stop.y - ty)) };
}

/* ---------------------------------------------------------------- flags */

function flagPlan({ pile }, words, room, above, wait = '') {
  // One line holds the verb, the count and the wait; the letters are narrow, a digit about 8px.
  const count = pile.count > 1 ? 16 + 9 * String(pile.count).length : 0;
  const oneLine = words.verb.length * 8 + count + (wait ? 10 + 8 * wait.length : 0) + 16;
  const width = Math.min(room, Math.max(oneLine, words.verb.length > 9 ? 184 : above > 250 ? 168 : 132));
  // A tall lane has room for larger flags and titles.
  const large = above >= 230 && width >= Math.max(124, words.verb.length * 10.2 + count + 18);
  const fits = width >= words.verb.length * 8.6 + count + 18;
  const shape = large || (above >= 140 && fits) ? 'big' : width >= oneLine ? 'slim' : 'tiny';
  // A count on the corner of the smallest flag takes a few pixels above its words.
  const head = large ? 56 : shape === 'big' ? 46 : shape === 'slim' ? 27 : count ? 42 : 38;
  const lines = pile.count === 1 && pile.title && width >= 76 ? clamp(Math.floor((above - head - 34) / 16), 0, 3) : 0;
  return { width, shape, large, head, lines, height: head + (lines ? lines * (large ? 18 : 16) + 4 : 0) };
}

/** How far up its stem a flag sits: the log of the wait, the oldest of all at the top and the others clear of it. */
function rise(wait, longest) {
  if (wait === undefined) return 0;
  if (wait >= longest) return 1;
  const floor = 30 * MINUTE;
  return 0.8 * Math.log(Math.max(wait, floor) / floor) / Math.log(Math.max(longest, 4 * HOUR) / floor);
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
  const planned = stations.flatMap((st, i) => {
    const pile = st.pile || st.held;
    if (!pile) return [];
    const heldOnly = !st.pile;
    const x = X(i);
    const next = after(i);
    const above = under?.at === i ? under.above : ty - top;
    const words = heldOnly ? { verb: 'Held' } : askWords(pile.ask);
    const oldest = !heldOnly && pile.oldestAt !== undefined && pile.oldestAt === ctx.oldestAt;
    const wait = pile.oldestAt ? now - Date.parse(pile.oldestAt) : undefined;
    const waited = wait === undefined ? undefined : age(wait);
    let plan = flagPlan({ pile }, words, roomTo(next, x), above, waited);
    // The oldest wait is never the small flag: where its neighbour crowds it, it reaches across and the neighbour sits lower.
    if (oldest && next < stations.length && plan.width < 110) {
      const wide = flagPlan({ pile }, words, roomTo(after(next), x), above, waited);
      const left = above - wide.height - 16;
      if (left >= 92) {
        plan = wide;
        under = { at: next, above: left };
      }
    }
    return [{ st, pile, heldOnly, x, above, words, oldest, wait, waited, plan }];
  });
  // Every flag of a line rises from where its tallest one clears the track, so of two the longer wait stands higher whatever their size.
  const floor = Math.max(...planned.map(({ plan }) => plan.height)) + 20;
  for (const { st, pile, heldOnly, x, above, words, oldest, wait, waited, plan } of planned) {
    const min = Math.min(floor, Math.max(plan.height + 20, above - 14));
    const off = min + rise(wait, ctx.longest) * Math.max(0, above - 14 - min);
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
  }
  return { svg, html };
}

/* ---------------------------------------------------------------- one lane */

/** How far a line's marks hang below its track. */
const depthOf = (project, index, geo, now, ctx) => below(project, index, geo, 0, now, ctx).depth + 10;

/** How high a line's head stands: its name, passes and words, then what no stage claims, which wraps. */
function headHeight(project, { compact, wide }) {
  const { shown, folded } = splitRuns(project.otherRuns);
  // About two capsules to a row; a fault chip and a folded mark take one each.
  const extras = (project.faults ? 30 : 0) + 30 * Math.ceil(shown.length / 2) + 24 * folded.length;
  // The words of a stall take two rows in a narrow head.
  return 30 + (wide ? 0 : compact ? 27 : 41) + (project.loop.stall ? (compact ? 20 : 41) : 0) + 44 + (extras ? extras + 4 : 0);
}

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
  const quiet = emptyLine(project);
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
  const state = `${lineClass(index)}${project.store.state === 'failed' ? ' stale' : ''}${unread ? ' unread' : ''}${loopClass(project)}`;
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
  const headTop = clamp(ty - 15, top + 4, Math.max(top + 4, top + height - headHeight(project, { compact, wide }) - 4));
  html.push(h('div', {
    class: `line-head ${state}${compact ? ' compact' : ''}`, 'data-key': `head-${project.id}`, style: { left: 14, top: headTop, width: headWidth },
  }, headRows(project, index, now, { strip: !wide, width: headWidth - 8, compact })));

  const lifted = flags(project, index, laneGeo, quiet ? top : roof, ty, now, ctx);
  svg.push(s('g', { class: state }, lifted.svg));

  const hanging = below(project, index, laneGeo, ty, now, laneCtx).stops;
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
    html.push(...hanging[i].nodes);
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
    const words = project.store.state === 'none' ? 'store not read yet' : emptyWords(project, now);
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
  // A line is at least as high as its head, so that nothing of it crosses into the next one.
  const needs = projects.map((project, index) => Math.max(MIN_LANE, depthOf(project, index, geo, now, ctx) + 66, headHeight(project, { compact: false, wide: false }) + 10));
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
