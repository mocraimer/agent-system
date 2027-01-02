/* The Run panel: one run, live or ended, against the past runs of its stage and model. */
/* global document */
import { api, follow, post, projectPath, refused } from './api.js';
import { armed, fresh } from './arm.js';
import { age, clock, clockDay, h, initial, s, span } from './draw.js';
import { evidenceUrl, fileList, toggleFile } from './files.js';
import { freezeForm } from './forms.js';
import { lineClass } from './map.js';
import { END_WORDS, ENDED_AWAY, endDot, glyph, PROVIDERS, spinner } from './marks.js';
import { OUTCOMES } from './more.js';
import * as notices from './notices.js';

let ctx;
let open;
/** What became of each dispatch asked for here, said in its run's panel whenever that is open. */
const again = new Map();
const runKey = (at) => `${at.project}|${at.run}`;

export function start(context) { ctx = context; }
export const isOpen = () => Boolean(open);
export const selected = () => (open ? { project: open.project } : undefined);
export function close() { open = undefined; }

export function show({ project, run }) {
  open = { project, run, texts: new Map(), shown: fresh(), focusTitle: true };
  void read();
}

async function read() {
  const at = open;
  if (!at || at.reading) return;
  at.reading = true;
  try {
    const detail = await api(projectPath(at.project, `runs/${encodeURIComponent(at.run)}`));
    Object.assign(at, { detail, error: undefined });
  } catch (error) {
    at.error = error.message;
  }
  at.reading = false;
  if (open === at) ctx.render();
}

/** Each poll while a run is still going reads it again, and after a read that failed. */
export function polled() {
  if (open && (!open.detail || open.error || open.detail.end === 'running')) void read();
}

/** What an ended dispatch says: one the server accepted may still have been refused. */
function ending(run, { state, error, result }) {
  const what = `Dispatching ${run} again`;
  if (state === 'unknown') return { bad: true, words: `Not known what became of dispatching ${run} again. ${error} Look at the runs before asking once more.` };
  if (state === 'failed') return { bad: true, words: `${what} ended in an error: ${error}` };
  const { outcome, runtimeDispatched } = result;
  const unstarted = runtimeDispatched === false;
  if (outcome.kind === 'completed') return { words: `${unstarted ? `Nothing was started for ${run}` : `Dispatched ${run} again`}: ${outcome.summary}` };
  return { bad: true, words: `${what}: ${OUTCOMES[outcome.kind] || outcome.kind}. ${outcome.summary} Next: ${outcome.nextAction}${unstarted ? ' No runtime was started.' : ''}` };
}

/** The server has only accepted the dispatch; what became of it is heard later. */
function asked(at, operation) {
  again.set(runKey(at), { open: true, words: 'Asked to dispatch this run again. A run it starts is on the map; how that ends is said here.' });
  notices.done(`Asked to dispatch ${at.run} again`);
  follow(operation, (now) => {
    const end = ending(at.run, now);
    again.set(runKey(at), end);
    (end.bad ? notices.bad : notices.done)(end.words);
    void ctx.poll();
    if (open && runKey(open) === runKey(at)) { void read(); ctx.render(); }
  });
}

async function send(kind) {
  const at = open;
  if (at.busy) return;
  at.busy = kind;
  at.back = undefined;
  again.delete(runKey(at));
  ctx.render();
  try {
    const result = await post(projectPath(at.project, `console/runs/${encodeURIComponent(at.run)}/${kind}`));
    if (kind === 'stop') notices.done(`Stopped ${at.run} (${result.data.taskId}), recorded as stopped by ${result.data.stoppedBy}`);
    else asked(at, result);
    void ctx.poll();
  } catch (error) {
    at.back = { message: error.message, known: refused(error) };
    notices.missed(`${kind === 'stop' ? 'Stopping' : 'Dispatching again'} ${at.run}`, error);
  }
  at.busy = undefined;
  at.confirm = false;
  if (open === at) { await read(); ctx.render(); }
}

/** After an answer that leaves it open, nothing is offered again until the run has been read. */
async function reread() {
  const at = open;
  if (at.reading) return;
  await read();
  if (!at.error) at.back = undefined;
  if (open === at) ctx.render();
}

export function click(element) {
  const what = element.dataset.do;
  if (what === 'ask-stop') { open.confirm = true; open.back = undefined; open.focusConfirm = true; }
  else if (what === 'keep') { open.confirm = false; open.focusStop = true; }
  else if (what === 'stop' || what === 'redispatch') return void send(what);
  else if (what === 'reread') return void reread();
  else if (what === 'file') return void readFile(element.dataset);
  ctx.render();
}

async function readFile(file) {
  const at = open;
  await toggleFile(at.texts, file);
  if (open === at) ctx.render();
}

export function afterDraw(root) {
  if (open?.focusTitle) {
    const title = root.querySelector('h1[tabindex]');
    if (title && open.detail) { open.focusTitle = false; title.focus({ preventScroll: true }); }
  }
  if (open?.focusConfirm) {
    const keep = root.querySelector('[data-do="keep"]');
    if (keep) { open.focusConfirm = false; keep.focus(); }
  }
  // “Stop run” takes the keyboard back once it has armed, unless the person has taken it elsewhere.
  if (open?.focusStop) {
    const stop = root.querySelector('[data-do="ask-stop"]:not(:disabled)');
    if (stop) { open.focusStop = false; if (document.activeElement === document.body) stop.focus(); }
  }
}

/* ---------------------------------------------------------------- drawing */

/** One line when what was asked is what ran; a difference is marked. */
function settings(run, running, now, old) {
  const { requested, ran } = run.settings;
  const started = `started ${clockDay(run.startedAt, now)}${old ? '' : ` (${age(now - Date.parse(run.startedAt))} ago)`}`;
  const differ = requested && ran && requested !== ran;
  const words = differ ? null : ran ? `${ran}${requested ? ', as asked' : ''}` : requested ? `${requested} asked${running ? ', what ran is reported when it ends' : ', what ran was not recorded'}` : 'not recorded';
  return h('section', { class: 'settings-line', 'data-key': 'settings', 'aria-label': 'Settings' },
    h('h2', null, 'Settings'),
    differ ? h('p', { class: 'differ', 'data-key': 'differ' },
      h('span', null, 'asked ', requested), h('b', { 'aria-label': 'but' }, '≠'), h('span', null, 'ran ', h('strong', null, ran)))
      : h('p', { 'data-key': 'same' }, words),
    h('p', { class: 'dim', 'data-key': 'started' }, started));
}

/** Elapsed, on one time line with a dot for every past run of the same stage and model. */
function timeline(run, elapsed) {
  const past = run.past || [];
  const usual = run.usual?.ms;
  const longest = Math.max(elapsed, usual || 0, ...past.map((p) => p.ms), 60_000) * 1.08;
  const W = 520;
  const x = (ms) => 6 + (ms / longest) * (W - 12);
  const stacks = new Map();
  const dots = past.map((p) => {
    const column = Math.round(x(p.ms) / 9);
    const level = stacks.get(column) || 0;
    stacks.set(column, level + 1);
    return endDot(p.end, column * 9, 52 - level * 9, 3.8, `${span(p.ms)}, ${END_WORDS[p.end]}`);
  });
  // The drawing starts at its highest dot: no empty band under the time above it.
  const top = 62 - Math.max(1, ...stacks.values()) * 9;
  return s('svg', {
    class: 'timeline', viewBox: `0 ${top - 7} ${W} ${103 - top}`, role: 'img',
    'aria-label': `${span(elapsed)} elapsed${usual ? `, usual ${span(usual)} over ${run.usual.runs} runs` : ', no usual time yet'}`,
  },
  dots,
  s('rect', { class: 'time-track', x: 6, y: 62, width: W - 12, height: 12, rx: 6 }),
  s('rect', { class: 'time-now', x: 6, y: 62, width: Math.max(12, x(elapsed) - 6), height: 12, rx: 6 }),
  usual ? [s('line', { class: 'usual-mark', x1: x(usual), x2: x(usual), y1: top - 4, y2: 80 }),
    s('text', { class: 'usual-word', x: Math.min(W - 40, Math.max(34, x(usual))), y: 93 }, `usual ${span(usual)}`)] : null,
  s('text', { class: 'edge-word', x: 6, y: 93 }, '0'),
  usual && x(usual) > W - 100 ? null : s('text', { class: 'edge-word end', x: W - 4, y: 93 }, span(longest)));
}

function pulse(run, old) {
  if (!run.pulse) return null;
  const max = Math.max(1, ...run.pulse.counts);
  return h('section', { 'data-key': 'pulse' },
    h('h2', null, 'Activity', run.lastHeardAt && !old ? h('span', { class: 'posted' }, `heard ${span(ctx.now() - Date.parse(run.lastHeardAt))} ago`) : null),
    h('div', { class: 'pulse', role: 'img', 'aria-label': `Events heard per ${span(run.pulse.sliceMs)}` },
      run.pulse.counts.map((n) => h('i', { class: n ? '' : 'none', style: n ? { height: `${Math.max(8, (n / max) * 100)}%` } : {} }))));
}

export function draw() {
  const picture = ctx.picture();
  const project = picture?.projects.find((p) => p.id === open.project);
  if (!project) return [];
  const index = picture.projects.indexOf(project);
  const run = open.detail;
  const top = h('header', { class: 'panel-top', 'data-key': 'top' },
    h('span', { class: `bullet ${lineClass(index)}`, 'aria-hidden': 'true' }, initial(project.name)),
    h('span', { class: 'panel-where' }, [project.name, run?.ref, run?.stage].filter(Boolean).join(' · ')),
    h('button', { type: 'button', class: 'close', 'data-key': 'close', 'data-act': 'close', 'aria-label': 'Close' }, '×'));
  if (!run) {
    return [top, h('div', { class: 'sheet', 'data-key': 'sheet' }, open.error
      ? h('p', { class: 'refusal', role: 'alert' }, `This run could not be read: ${open.error}`)
      : h('div', { class: 'loading', 'aria-label': 'Reading the run' }, h('i'), h('i'), h('i')))];
  }
  const running = run.end === 'running';
  // When it can no longer be read, that it was running is old news, and no time is counted on.
  const unread = project.records === 'failed' ? 'run records can’t be read'
    : ctx.offline() ? 'the console is not answering'
      : open.error ? 'this run can’t be read again' : undefined;
  const old = Boolean(unread) && (running || ENDED_AWAY.has(run.end));
  // Only a run that is going is counted up to now: one that ended without a recorded time has no duration.
  const ended = run.endedAt ? Date.parse(run.endedAt) : running ? ctx.now() : undefined;
  const elapsed = ended === undefined ? undefined : Math.max(0, ended - Date.parse(run.startedAt));
  // A run nobody knows the end of has no duration to draw: its age is what is known.
  const away = old || ENDED_AWAY.has(running ? run.state : run.end);
  const timed = !away && elapsed !== undefined;
  const over = timed && run.usual && elapsed - run.usual.ms >= 60_000 ? `${span(elapsed - run.usual.ms)} over usual` : undefined;
  const state = !running ? END_WORDS[run.end]
    : old && running ? `as last read: ${unread}`
    : run.state === 'quiet' ? `quiet${run.lastHeardAt ? ` for ${span(ctx.now() - Date.parse(run.lastHeardAt))}` : ''}`
      : run.state === 'lost' ? 'lost: its dispatcher is gone' : run.state === 'uncertain' ? 'end unknown' : 'running';

  const sheet = h('div', { class: 'sheet', 'data-key': `sheet-${run.id}`, tabindex: -1 },
    h('h1', { tabindex: -1, dir: 'auto', 'data-key': 'title' }, run.title || (run.ref ? `${run.stage || 'run'} on ${run.ref}` : run.id)),
    h('p', { class: 'model', 'data-key': 'model' }, glyph(run.provider, 14), [PROVIDERS[run.provider], run.model, run.effort].filter(Boolean).join(' · ')),
    h('div', { class: 'elapsed', 'data-key': 'elapsed' },
      h('strong', null, old ? clockDay(run.startedAt, ctx.now()) : away ? `${age(ctx.now() - Date.parse(run.startedAt))} ago` : timed ? span(elapsed) : 'duration unknown'),
      h('span', { class: `run-state ${old ? 'old' : running ? run.state : run.end}` }, running && !old && run.state === 'working' ? h('i', { class: 'live-dot', 'aria-hidden': 'true' }) : null, state),
      over ? h('span', { class: 'run-over' }, over) : !timed || run.usual ? null : h('span', { class: 'dim' }, 'no usual time yet')),
    timed ? h('div', { 'data-key': 'timeline' }, timeline(run, elapsed)) : null,
    timed && run.past?.length ? h('p', { class: 'legend-line', 'data-key': 'legend' }, `${run.past.length} past runs of this stage and model, one dot each`) : null,
    running && run.state === 'no-steps' ? h('p', { class: 'note', 'data-key': 'nosteps' }, 'This runtime reports nothing until it ends.') : null,
    pulse(run, old),
    run.doing ? h('p', { class: 'doing', 'data-key': 'doing', dir: 'auto' }, running && !old ? spinner('Working on this step') : null, run.doing) : null,
    run.steps?.length ? h('ol', { class: 'steps', 'data-key': 'steps', 'aria-label': 'Last steps, newest first' },
      run.steps.map((step, i) => h('li', { 'data-key': `${step.at}-${i}` }, h('time', null, clock(step.at)), h('span', { dir: 'auto' }, step.what)))) : null,
    run.summary ? h('p', { class: 'summary', 'data-key': 'summary', dir: 'auto' }, run.summary) : null,
    settings(run, running, ctx.now(), old),
    run.files?.length ? h('section', { 'data-key': 'files' }, h('h2', null, 'Files'),
      fileList(run.files.map((name) => ({ name, url: evidenceUrl(run.id, name) })), open.texts)) : null,
    run.ref ? h('div', { class: 'more-about', 'data-key': 'about' },
      h('details', null, h('summary', null, 'Freeze as case'), h('div', { 'data-keep': true }, freezeForm(project, { ref: run.ref }, run.id)))) : null);

  const told = again.get(runKey(open));
  // One that was asked for is not asked for twice.
  const canRedispatch = Boolean(run.canRedispatch) && !told?.open;
  // What can be done is offered only on a run that has just been read; the row arms afresh whenever its buttons change.
  const unsure = open.back && !open.back.known;
  const offered = !old && !ctx.offline() && !unsure;
  const asking = open.confirm && offered && run.canStop;
  const row = `run ${open.shown} ${asking ? 'ask' : 'row'} ${Boolean(run.canStop)} ${canRedispatch}`;
  const shut = Boolean(open.busy) || !armed(row);
  const act = (cls, what, label, off = shut) => h('button', { class: cls, type: 'button', 'data-key': what, 'data-do': what, 'data-once': true, disabled: off }, label);
  const buttons = [];
  if (asking) {
    buttons.push(h('p', { class: 'action-note', 'data-key': 'sure' }, 'Stop this run? It is recorded as stopped by you.'),
      // “Keep running” stands where “Stop run” was.
      h('div', { class: 'action-row', 'data-key': 'confirm', 'data-arm': row },
        // It changes nothing, so it is not armed: the keyboard goes to it at once.
        act('secondary', 'keep', 'Keep running', Boolean(open.busy)),
        act('danger', 'stop', open.busy === 'stop' ? 'Stopping…' : 'Yes, stop it')));
  } else if (offered && (run.canStop || canRedispatch)) {
    buttons.push(h('div', { class: 'action-row', 'data-key': 'buttons', 'data-arm': row },
      run.canStop ? act('secondary danger-text', 'ask-stop', 'Stop run') : null,
      canRedispatch ? act('secondary', 'redispatch', open.busy === 'redispatch' ? 'Dispatching…' : 'Re-dispatch') : null));
  }
  const footer = [
    told ? h('p', { class: told.bad ? 'refusal' : 'action-note', 'data-key': 'again', role: told.bad ? 'alert' : 'status', dir: 'auto' }, told.words) : null,
    open.back?.known ? h('p', { class: 'refusal', 'data-key': 'refused', role: 'alert' }, `Refused, nothing changed: ${open.back.message}`) : null,
    unsure ? h('div', { class: 'refusal', 'data-key': 'unsure', role: 'alert' }, h('strong', null, 'Not known whether this happened'), h('p', null, open.back.message),
      h('button', { class: 'secondary', type: 'button', 'data-do': 'reread' }, 'Read again')) : null,
    buttons,
  ].flat().filter(Boolean);
  return [top, h('div', { class: 'panel-body', 'data-key': 'body' },
    h('div', { class: 'sheet-column', 'data-key': 'column' }, sheet, footer.length ? h('footer', { class: 'panel-actions', 'data-key': 'actions' }, footer) : null))];
}
