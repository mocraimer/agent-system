/* The Run panel: one run, live or ended, against the past runs of its stage and model. */
import { api, apiText, post, projectPath } from './api.js';
import { age, clock, h, initial, s, span } from './draw.js';
import { freezeForm } from './forms.js';
import { lineClass } from './map.js';
import { ENDED_AWAY, endDot, glyph, PROVIDERS, spinner } from './marks.js';

let ctx;
let open;

export function start(context) { ctx = context; }
export const isOpen = () => Boolean(open);
export const selected = () => (open ? { project: open.project } : undefined);
export function close() { open = undefined; }

export function show({ project, run }) {
  open = { project, run, files: new Map(), focusTitle: true };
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

/** Each poll while a run is still going reads it again. */
export function polled() {
  if (open && (!open.detail || open.detail.end === 'running')) void read();
}

async function send(kind) {
  const at = open;
  if (at.busy) return;
  at.busy = true;
  ctx.render();
  try {
    const result = await post(projectPath(at.project, `console/runs/${encodeURIComponent(at.run)}/${kind}`));
    at.result = kind === 'stop'
      ? `Stopped ${at.run} (${result.data.taskId}), recorded as stopped by ${result.data.stoppedBy}`
      : `Redispatch of ${at.run} started (${result.id})`;
    ctx.say(at.result);
    void ctx.poll();
  } catch (error) {
    at.result = undefined;
    at.refused = error.message;
  }
  at.busy = false;
  at.confirm = false;
  if (open === at) { await read(); ctx.render(); }
}

export function click(element) {
  const what = element.dataset.do;
  if (what === 'ask-stop') { open.confirm = true; open.refused = undefined; open.focusConfirm = true; }
  else if (what === 'keep') open.confirm = false;
  else if (what === 'stop' || what === 'redispatch') return void send(what);
  else if (what === 'file') return void readFile(element.dataset.name);
  ctx.render();
}

async function readFile(name) {
  const at = open;
  if (at.files.has(name)) at.files.delete(name);
  else {
    try { at.files.set(name, await apiText(`/api/evidence/runs/${encodeURIComponent(at.run)}/${encodeURIComponent(name)}`)); }
    catch (error) { at.files.set(name, error.message); }
  }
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
}

/* ---------------------------------------------------------------- drawing */

const END_WORDS = { running: 'running', confirmed: 'done and confirmed', unconfirmed: 'ended, not confirmed', stopped: 'stopped', lost: 'lost', uncertain: 'end unknown' };

/** One line when what was asked is what ran; a difference is marked. */
function settings(run, running, now, old) {
  const { requested, ran } = run.settings;
  const started = `started ${clock(run.startedAt)}${old ? '' : ` (${age(now - Date.parse(run.startedAt))} ago)`}`;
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

function pulse(run) {
  if (!run.pulse) return null;
  const max = Math.max(1, ...run.pulse.counts);
  return h('section', { 'data-key': 'pulse' },
    h('h2', null, 'Activity', run.lastHeardAt ? h('span', { class: 'posted' }, `heard ${span(ctx.now() - Date.parse(run.lastHeardAt))} ago`) : null),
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
  // From records that can no longer be read: that it was running is old news, and no time is counted on.
  const old = project.records === 'failed' && (running || ENDED_AWAY.has(run.end));
  const ended = run.endedAt ? Date.parse(run.endedAt) : ctx.now();
  const elapsed = Math.max(0, ended - Date.parse(run.startedAt));
  // A run nobody knows the end of has no duration to draw: its age is what is known.
  const away = old || ENDED_AWAY.has(running ? run.state : run.end);
  const over = !away && run.usual && elapsed - run.usual.ms >= 60_000 ? `${span(elapsed - run.usual.ms)} over usual` : undefined;
  const state = !running ? END_WORDS[run.end]
    : old && running ? 'as last read: run records can’t be read'
    : run.state === 'quiet' ? `quiet${run.lastHeardAt ? ` for ${span(ctx.now() - Date.parse(run.lastHeardAt))}` : ''}`
      : run.state === 'lost' ? 'lost: its dispatcher is gone' : run.state === 'uncertain' ? 'end unknown' : 'running';

  const sheet = h('div', { class: 'sheet', 'data-key': `sheet-${run.id}`, tabindex: -1 },
    h('h1', { tabindex: -1, dir: 'auto', 'data-key': 'title' }, run.title || (run.ref ? `${run.stage || 'run'} on ${run.ref}` : run.id)),
    h('p', { class: 'model', 'data-key': 'model' }, glyph(run.provider, 14), [PROVIDERS[run.provider], run.model, run.effort].filter(Boolean).join(' · ')),
    h('div', { class: 'elapsed', 'data-key': 'elapsed' },
      h('strong', null, old ? clock(run.startedAt) : away ? `${age(ctx.now() - Date.parse(run.startedAt))} ago` : span(elapsed)),
      h('span', { class: `run-state ${old ? 'old' : running ? run.state : run.end}` }, running && !old && run.state === 'working' ? h('i', { class: 'live-dot', 'aria-hidden': 'true' }) : null, state),
      over ? h('span', { class: 'run-over' }, over) : away || run.usual ? null : h('span', { class: 'dim' }, 'no usual time yet')),
    away ? null : h('div', { 'data-key': 'timeline' }, timeline(run, elapsed)),
    !away && run.past?.length ? h('p', { class: 'legend-line', 'data-key': 'legend' }, `${run.past.length} past runs of this stage and model, one dot each`) : null,
    running && run.state === 'no-steps' ? h('p', { class: 'note', 'data-key': 'nosteps' }, 'This runtime reports nothing until it ends.') : null,
    pulse(run),
    run.doing ? h('p', { class: 'doing', 'data-key': 'doing', dir: 'auto' }, running ? spinner('Working on this step') : null, run.doing) : null,
    run.steps?.length ? h('ol', { class: 'steps', 'data-key': 'steps', 'aria-label': 'Last steps, newest first' },
      run.steps.map((step, i) => h('li', { 'data-key': `${step.at}-${i}` }, h('time', null, clock(step.at)), h('span', { dir: 'auto' }, step.what)))) : null,
    run.summary ? h('p', { class: 'summary', 'data-key': 'summary', dir: 'auto' }, run.summary) : null,
    settings(run, running, ctx.now(), old),
    run.files?.length ? h('section', { 'data-key': 'files' }, h('h2', null, 'Files'),
      h('ul', { class: 'files' }, run.files.map((name) => h('li', { 'data-key': name },
        h('button', { class: 'link', type: 'button', 'data-do': 'file', 'data-name': name, 'aria-expanded': open.files.has(name) ? 'true' : 'false' }, name),
        open.files.has(name) ? h('pre', { class: 'output', tabindex: 0 }, open.files.get(name)) : null)))) : null,
    run.ref ? h('div', { class: 'more-about', 'data-key': 'about' },
      h('details', null, h('summary', null, 'Freeze as case'), h('div', { 'data-keep': true }, freezeForm(project.id, { ref: run.ref }, run.id)))) : null);

  const buttons = [];
  if (open.confirm) {
    buttons.push(h('p', { class: 'action-note', 'data-key': 'sure' }, 'Stop this run? It is recorded as stopped by you.'),
      h('div', { class: 'action-row', 'data-key': 'confirm' },
        h('button', { class: 'danger', type: 'button', 'data-key': 'stop', 'data-do': 'stop', disabled: open.busy }, 'Yes, stop it'),
        h('button', { class: 'secondary', type: 'button', 'data-key': 'keep', 'data-do': 'keep' }, 'Keep running')));
  } else if (!old && (run.canStop || run.canRedispatch)) {
    buttons.push(h('div', { class: 'action-row', 'data-key': 'buttons' },
      run.canStop ? h('button', { class: 'secondary danger-text', type: 'button', 'data-key': 'ask-stop', 'data-do': 'ask-stop' }, 'Stop run') : null,
      run.canRedispatch ? h('button', { class: 'secondary', type: 'button', 'data-key': 'redispatch', 'data-do': 'redispatch', disabled: open.busy }, 'Re-dispatch') : null));
  }
  const footer = [
    open.result ? h('p', { class: 'said', 'data-key': 'result', role: 'status' }, open.result) : null,
    open.refused ? h('p', { class: 'refusal', 'data-key': 'refused', role: 'alert' }, `Refused, nothing changed: ${open.refused}`) : null,
    buttons,
  ].flat().filter(Boolean);
  return [top, h('div', { class: 'panel-body', 'data-key': 'body' },
    h('div', { class: 'sheet-column', 'data-key': 'column' }, sheet, footer.length ? h('footer', { class: 'panel-actions', 'data-key': 'actions' }, footer) : null))];
}
