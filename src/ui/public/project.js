/*
 * One project: its line, large, and every item standing at a station, oldest
 * first. It says where each item is and how long it has been there, lets a
 * stage be paused, and proposes a change to the policy the loop reads.
 */
import { api, post, projectPath } from './api.js';
/* global window */
import { age, clamp, h, HOUR, keep, s, span } from './draw.js';
import { faultFlag, headRows, loopClass, otherRuns } from './map.js';
import { askWords, capsuleFace, ENDED_AWAY, foldedMark, itemNumber, passStrip, runName, runTimes, spinner, splitRuns } from './marks.js';

let ctx;
let open;

export function start(context) { ctx = context; }

export function show(id) {
  const picture = ctx.picture();
  const next = picture.projects.find((p) => p.id === id) || picture.projects[0];
  if (open?.id !== next?.id) open = next ? { id: next.id, expanded: new Set(), off: false } : undefined;
  if (open) {
    void read();
    void readTrust();
  }
}

export function polled() {
  if (!open) return;
  const moved = open.revision !== ctx.picture()?.revision;
  if (open.error || (moved && Date.now() - open.readAt > 4000)) void read();
}

async function read() {
  const at = open;
  if (at.reading) return;
  at.reading = true;
  at.revision = ctx.picture()?.revision;
  at.readAt = Date.now();
  try {
    at.view = await api(projectPath(at.id, 'console/view'));
    at.error = undefined;
  } catch (error) {
    at.error = error.message;
  }
  at.reading = false;
  if (open === at) ctx.render();
}

/** How far each kind of work has been let go, as the records name stages; the policy rows themselves carry a rung. */
async function readTrust() {
  const at = open;
  try {
    const all = await api('/api/improve');
    at.trust = all.projects.find((p) => p.id === at.id)?.trust || [];
  } catch {
    at.trust = [];
  }
  if (open === at) ctx.render();
}

/* ---------------------------------------------------------------- acting */

export async function click(element) {
  const what = element.dataset.do;
  const at = open;
  if (what === 'expand') {
    const { stage } = element.dataset;
    if (at.expanded.has(stage)) at.expanded.delete(stage);
    else at.expanded.add(stage);
  } else if (what === 'off') at.off = !at.off;
  // A person asked: the store itself is read now, not at its next turn.
  else if (what === 'read-store') return void api(projectPath(at.id, 'console/view?refresh=wait')).then((view) => { at.view = view; void ctx.poll(); ctx.render(); }, (error) => { at.error = error.message; ctx.render(); });
  else if (what === 'ask-pause') at.confirm = { stage: element.dataset.stage, focus: true };
  else if (what === 'keep') at.confirm = undefined;
  else if (what === 'pause') return pause(element.dataset.stage, element.dataset.paused === 'true');
  else if (what === 'propose') propose(element.dataset.kind, element.dataset.row, element);
  else if (what === 'close-propose') at.form = undefined;
  ctx.render();
}

async function pause(stage, paused) {
  const at = open;
  if (at.busy) return;
  at.busy = true;
  ctx.render();
  try {
    await post(projectPath(at.id, `console/stages/${stage}/${paused ? 'resume' : 'pause'}`));
    at.said = `${stage} ${paused ? 'resumed' : 'paused'}; the next pass reads it`;
    ctx.say(at.said);
    at.refused = undefined;
    at.confirm = undefined;
    await ctx.poll();
  } catch (error) {
    at.refused = { stage, message: error.message };
  }
  at.busy = false;
  if (open === at) { await read(); ctx.render(); }
}

export function escape() {
  if (!open || (!open.form && !open.confirm)) return false;
  open.form = undefined;
  open.confirm = undefined;
  ctx.render();
  return true;
}

export function afterDraw(root) {
  if (!open) return;
  if (open.confirm?.focus) {
    const keep = root.querySelector('[data-do="keep"]');
    if (keep) { open.confirm.focus = false; keep.focus(); }
  }
  if (open.form?.focus) {
    const first = root.querySelector('.propose input:not([readonly])');
    if (first) { open.form.focus = false; first.focus(); }
  }
  // How many cards fit is measured from where the columns begin.
  const cards = root.querySelector('.pj-columns');
  if (!cards) return;
  const room = Math.round(root.clientHeight - (cards.getBoundingClientRect().top - root.getBoundingClientRect().top + root.scrollTop) - 46);
  if (Math.abs((open.room || 0) - room) > 4) {
    open.room = room;
    window.requestAnimationFrame(ctx.render);
  }
}

/* ---------------------------------------------------------------- proposing */

const rows = () => [...(open.view?.policy.stopLines || []), ...(open.view?.policy.tiers || []), ...(open.view?.policy.limits || [])];
const pullUrl = (project, pr) => `https://github.com/${project.repo}/pull/${pr}`;
const out = (href, ...words) => h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, ...words);
const tierParts = (value) => String(value).split(' · ');

/** The same three changes the policy takes, each opening a pull request; nothing is edited in place. */
function propose(kind, key, anchor) {
  const at = open;
  const project = ctx.picture().projects.find((p) => p.id === at.id);
  const row = rows().find((r) => r.kind === kind && r.key === key);
  if (!row) return;
  const value = row.proposed?.value ?? row.live;
  const input = (label, initial, attributes = {}) => {
    const field = h('input', { value: initial, ...attributes });
    return { field, node: h('label', null, label, field) };
  };
  let fields;
  let body;
  let title;
  if (kind === 'stop-line') {
    title = `Stop-line for ${key === 'default' ? 'all other work' : key}`;
    const rung = input('Highest rung the loop may reach', value, { type: 'number', min: 0, max: 20 });
    fields = [rung];
    body = () => ({ kind, label: key, value: Number(rung.field.value) });
  } else if (kind === 'tier') {
    const [runtime = '', model = '', effort = '', five = '', weekly = ''] = tierParts(value);
    title = `Who runs ${row.stage}`;
    const runtimeField = input('Runtime', runtime, { readonly: true });
    const modelField = input('Model', model);
    const effortField = input('Effort', effort);
    const fiveField = input('Five-hour %', five.replace('%', ''), { type: 'number' });
    const weeklyField = input('Weekly %', weekly.replace('%', ''), { type: 'number' });
    fields = [runtimeField, modelField, effortField, fiveField, weeklyField];
    body = () => ({ kind, stage: row.stage, runtime, model: modelField.field.value, effort: effortField.field.value, fiveHourPercent: Number(fiveField.field.value), weeklyPercent: Number(weeklyField.field.value) });
  } else {
    title = key.replaceAll('_', ' ');
    const limit = input('New value', value);
    fields = [limit];
    body = () => ({ kind, setting: key, value: limit.field.value });
  }
  const result = h('div', { role: 'status' });
  const submit = h('button', { class: 'primary', type: 'submit' }, 'Propose');
  const form = h('form', null,
    h('p', { class: 'dim' }, `Live now: ${row.live}. A change opens a pull request; the loop reads only merged policy.`),
    row.proposed ? h('p', null, `Already proposed: ${row.proposed.value}, in `, out(pullUrl(project, row.proposed.pr), `PR #${row.proposed.pr}`)) : null,
    h('div', { class: 'form-grid' }, fields.map((f) => f.node)),
    submit, result);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    submit.disabled = true;
    try {
      const { data } = await post(projectPath(at.id, 'console/policy'), body());
      result.replaceChildren(h('p', { class: 'said' }, `${data.opened ? 'Opened' : 'Updated'} `, out(pullUrl(project, data.pr), `PR #${data.pr}`), ` on ${data.branch}: ${data.live} → ${data.proposed}`));
      await read();
    } catch (error) {
      result.replaceChildren(h('p', { class: 'refusal', role: 'alert' }, error.message));
    }
    submit.disabled = false;
  });
  const rect = anchor.getBoundingClientRect();
  const width = 340;
  const left = clamp(rect.left + rect.width / 2 - width / 2, 8, window.innerWidth - width - 8);
  const low = rect.bottom > window.innerHeight * 0.55;
  at.form = {
    key: `${kind}-${key}`, title, form, focus: true,
    place: low ? { left, bottom: window.innerHeight - rect.top + 8 } : { left, top: rect.bottom + 8 },
  };
}

/* ---------------------------------------------------------------- drawing */

const DAY = 24 * HOUR;
/** The card's left edge grows with age: thin under an hour, heaviest at two weeks. */
const weight = (ms) => Math.round(2 + 8 * clamp(Math.log(Math.max(ms, HOUR) / HOUR) / Math.log((14 * DAY) / HOUR), 0, 1));
const sinceOf = (item) => item.since || item.updatedAt || item.createdAt;
const shortModel = (model) => String(model).replace(/^claude-/, '').replace(/-20\d{6}$/, '');

const tick = (ok) => s('svg', { class: `icon ${ok ? 'ok' : 'bad'}`, width: 12, height: 12, viewBox: '0 0 16 16', 'aria-hidden': 'true' }, s('path', { d: ok ? 'M2.5 8.5 6.2 12 13.5 4' : 'M3.5 3.5l9 9M12.5 3.5l-9 9' }));

/** What an item's card says beside its title. */
function cardMarks(item, run, blocked, queued, now) {
  const marks = item.marks || {};
  const list = [];
  if (run) {
    const times = runTimes(run, now);
    list.push(h('span', { class: `mk run ${run.state}` }, run.state === 'working' ? h('i', { class: 'live-dot', 'aria-hidden': 'true' }) : null,
      { lost: 'lost', uncertain: 'end unknown', quiet: 'quiet', old: 'run as last read' }[run.state] || `running ${span(times.elapsed)}`));
  }
  if (item.ask && !item.held) list.push(h('span', { class: 'mk ask' }, askWords(item.ask).short || askWords(item.ask).verb));
  if (item.held) list.push(h('span', { class: 'mk held' }, 'held'));
  if (blocked) list.push(h('span', { class: 'mk blocked' }, 'blocked'));
  if (queued) list.push(h('span', { class: 'mk' }, 'queued'));
  if (marks.findings) {
    list.push(h('span', { class: 'mk', 'data-tip': `${marks.findings} finding${marks.findings === 1 ? '' : 's'} in the review` },
      h('span', { class: 'finding-dots', 'aria-hidden': 'true' }, Array.from({ length: Math.min(marks.findings, 4) }, () => h('i'))), h('span', { class: 'sr' }, 'findings '), marks.findings));
  }
  if (marks.rounds?.used) {
    list.push(h('span', { class: 'mk', 'data-tip': `${marks.rounds.used} of ${marks.rounds.allowed} fix rounds used` },
      h('span', { class: 'round-dots', 'aria-hidden': 'true' }, Array.from({ length: Math.min(marks.rounds.allowed, 5) }, (_, i) => h('i', { class: i < marks.rounds.used ? 'on' : '' }))),
      h('span', { class: 'sr' }, `${marks.rounds.used} of ${marks.rounds.allowed} fix rounds`)));
  }
  if (marks.checks === 'passing') list.push(h('span', { class: 'mk', 'data-tip': 'Checks pass' }, tick(true), 'checks'));
  if (marks.checks === 'failing') list.push(h('span', { class: 'mk bad', 'data-tip': marks.failing?.join(', ') || 'Checks fail' }, tick(false), 'checks'));
  if (marks.checks === 'running') list.push(h('span', { class: 'mk' }, spinner('Checks are running'), 'checks'));
  return list;
}

function card(project, stage, item, context) {
  const { now, run, blocked, queued } = context;
  const waited = sinceOf(item) ? now - Date.parse(sinceOf(item)) : undefined;
  const marks = cardMarks(item, run, blocked, queued, now);
  // A run nobody knows the end of is history: its card still opens what the item asks.
  const opens = run && run.state !== 'uncertain' ? { 'data-act': 'run', 'data-run': run.id }
    : item.action && item.station ? { 'data-act': 'pile', 'data-stage': stage, 'data-at': item.held ? 'held' : 'pile', 'data-ref': item.ref }
      : { 'data-act': 'record', 'data-ref': item.ref };
  return h('li', { 'data-key': item.ref },
    h('button', {
      type: 'button', class: `item${item.ask ? ' due' : ''}`, 'data-key': `card-${item.ref}`, 'data-project': project.id, ...opens,
      style: { 'border-left-width': weight(waited ?? 0) },
      'aria-label': `${item.ref} ${item.title}${waited === undefined ? '' : `, ${age(waited)}`}`,
      'data-tip': [blocked?.reason, item.because].filter(Boolean).join(' · ') || undefined,
    },
    h('span', { class: 'item-top' }, h('b', null, item.kind === 'pull' ? `PR ${itemNumber(item.ref)}` : item.ref), h('span', null, waited === undefined ? '' : age(waited))),
    h('span', { class: 'item-title', dir: 'auto' }, item.title),
    marks.length ? h('span', { class: 'item-marks' }, marks) : null));
}

const CARD = 92;

/** With the loop's state unknown nothing is said of what is paused, and nothing is offered. */
function pauseButton(project, st, now, key) {
  if (project.loop.state === 'unknown') return null;
  const confirm = open.confirm?.stage === st.stage;
  return h('button', {
    type: 'button', class: `pj-pause${st.paused ? ' on' : ''}`, 'data-key': key, 'data-do': 'ask-pause', 'data-stage': st.stage,
    'aria-label': st.paused ? `Resume ${st.stage}` : `Pause ${st.stage}`, 'aria-expanded': confirm ? 'true' : 'false',
    'data-tip': st.paused ? `Paused by ${st.paused.by}, ${age(now - Date.parse(st.paused.at))} ago` : `Pause ${st.stage}: nothing new starts there`,
  }, st.paused ? [h('span', { class: 'is' }, 'paused'), h('span', { class: 'do' }, 'resume ▸')] : 'pause');
}

function confirmPause(st) {
  if (open.confirm?.stage !== st.stage) return null;
  const verb = st.paused ? 'Resume' : 'Pause';
  return h('div', { class: 'pj-confirm', 'data-key': 'confirm', role: 'alertdialog', 'aria-label': `${verb} ${st.stage}?` },
    h('p', null, st.paused ? `Resume ${st.stage}? The loop may start work there again.` : `Pause ${st.stage}? Nothing new starts there; runs under way finish.`),
    open.refused?.stage === st.stage ? h('p', { class: 'refusal', role: 'alert' }, open.refused.message) : null,
    h('div', null,
      h('button', { type: 'button', class: 'primary', 'data-key': 'yes', 'data-do': 'pause', 'data-stage': st.stage, 'data-paused': st.paused ? 'true' : 'false', disabled: open.busy }, verb),
      h('button', { type: 'button', class: 'secondary', 'data-key': 'keep', 'data-do': 'keep' }, 'Cancel')));
}

function tierChips(project, stage, where) {
  return (open.view?.policy.tiers || []).filter((row) => row.stage === stage).map((row) => {
    const [runtime, model, effort] = tierParts(row.live);
    return h('span', { class: 'tier', 'data-key': row.key },
      h('button', {
        type: 'button', 'data-key': `${where}-${row.key}`, 'data-do': 'propose', 'data-kind': 'tier', 'data-row': row.key,
        'aria-label': `${stage} runs ${model} ${effort} on ${runtime}. Propose a change`, 'data-tip': `${row.live}. Press to propose a change`,
      }, h('b', null, shortModel(model)), h('span', null, effort)),
      proposedMark(project, row));
  });
}

function columns(project, now, small) {
  const items = open.view.board.items;
  // An item with more than one run shows one that is going on.
  const runs = new Map(project.stations.flatMap((st) => st.runs).filter((r) => r.ref)
    .sort((a, b) => Number(ENDED_AWAY.has(b.state)) - Number(ENDED_AWAY.has(a.state))).map((r) => [r.ref, r]));
  // On a narrow screen the columns stack, so each shows a few and opens on request.
  const fits = small ? 5 : Math.max(2, Math.floor((open.room || 420) / CARD));
  const idle = (item) => Number(!runs.has(item.ref) || ENDED_AWAY.has(runs.get(item.ref).state));
  return project.stations.map((st) => {
    // What is being worked on first, and it is never folded away; then the oldest, what has no date last.
    const here = items.filter((item) => item.station === st.stage).sort((a, b) => idle(a) - idle(b) || String(sinceOf(a) || '~').localeCompare(String(sinceOf(b) || '~')));
    const all = open.expanded.has(st.stage);
    const shown = all || here.length <= fits ? here : here.slice(0, Math.max(fits - 1, here.filter((item) => !idle(item)).length));
    return h('div', { class: `pj-column${here.length ? '' : ' empty'}`, 'data-key': st.stage, role: 'group', 'aria-label': `${st.stage}, ${here.length} item${here.length === 1 ? '' : 's'}` },
      small ? h('div', { class: `pj-column-head${st.beyondStop ? ' beyond' : ''}`, 'data-key': 'name' },
        h('h3', null, st.stage, ' ', h('span', null, here.length)),
        uncarded(project, st, now),
        splitRuns(st.runs).folded.map((mark) => foldedMark(project, st.stage, mark)),
        tierChips(project, st.stage, 'col'), pauseButton(project, st, now, 'pause'), confirmPause(st)) : null,
      h('ul', { 'data-key': 'items' }, shown.map((item) => card(project, st.stage, item, {
        now, run: runs.get(item.ref), blocked: st.blocked.find((b) => b.ref === item.ref), queued: st.queued.includes(item.ref),
      }))),
      here.length > shown.length || (all && here.length > fits)
        ? h('button', { type: 'button', class: 'pj-more', 'data-key': 'more', 'data-do': 'expand', 'data-stage': st.stage, 'aria-expanded': all ? 'true' : 'false' }, all ? 'fold' : `+${here.length - shown.length}`)
        : null);
  });
}

/** The runs going on at a station that no card shows, each with its capsule, as on the map. */
function uncarded(project, st, now) {
  const items = open.view?.board.items;
  if (!items) return null;
  return splitRuns(st.runs).shown.filter((run) => !items.some((item) => item.ref === run.ref && item.station)).map((run) => h('button', {
    class: `cap small ${run.state}`, type: 'button', 'data-key': `run-${run.id}`, 'data-act': 'run', 'data-project': project.id, 'data-run': run.id,
    'aria-label': runName(run, now), 'data-tip': run.title || runName(run, now),
  }, capsuleFace(run, now)));
}

/** One station of the large line, with its pause at it. */
function station(project, st, i, now, small) {
  const stall = project.loop.stall;
  const stalled = stall?.stages.includes(st.stage);
  const passing = project.loop.state === 'in-pass' && project.loop.stagesNow.includes(st.stage);
  const first = st.beyondStop && !project.stations[i - 1]?.beyondStop;
  return h('div', { class: `pj-stop${st.beyondStop ? ' beyond' : ''}${first ? ' after-stop' : ''}${stalled ? ' stalled' : ''}`, 'data-key': st.stage },
    h('p', { class: 'pj-name', 'data-key': 'name', 'data-tip': `${st.stage}: ${st.does}${st.beyondStop ? ' (past the stop-line)' : ''}` }, st.stage),
    h('button', {
      type: 'button', class: `station${st.paused ? ' paused' : ''}${passing ? ' passing' : ''}${st.pile ? ' flagged' : ''}`, 'data-key': 'dot',
      'data-act': 'station', 'data-project': project.id, 'data-stage': st.stage, 'aria-label': `${st.stage} on ${project.name}${st.paused ? ', paused' : ''}`,
    }, h('i')),
    small ? null : uncarded(project, st, now),
    small ? null : splitRuns(st.runs).folded.map((mark) => foldedMark(project, st.stage, mark)),
    small ? null : pauseButton(project, st, now, 'pause'),
    small ? null : confirmPause(st));
}

const template = (list) => list.map((w) => `minmax(0, ${w}fr)`).join(' ');

const proposedMark = (project, row) => (row.proposed ? h('a', {
  class: 'proposed-mark', href: pullUrl(project, row.proposed.pr), target: '_blank', rel: 'noopener noreferrer',
  'data-tip': `Proposed: ${row.proposed.value}, in PR #${row.proposed.pr}`, 'aria-label': `Proposed ${row.proposed.value} in pull request ${row.proposed.pr}`,
}, `PR ${row.proposed.pr}`) : null);

/** A station with nothing standing at it gives up some of its width to those with cards. */
const weights = (project) => project.stations.map((st) => (!open.view || open.view.board.items.some((item) => item.station === st.stage) ? 1 : 0.64));

/** How far each kind of work may go: a short line under the large one, ending where its stop-line is. */
function reach(project, weight_, small) {
  const stages = project.stations.map((st) => st.stage);
  return (open.view?.policy.stopLines || []).map((row) => {
    const name = row.key === 'default' ? 'other work' : row.key.replace(/^type:/, '');
    const stage = row.stopAfter || (row.key === 'default' ? project.stopAfter : open.trust?.find((t) => `type:${t.workType}` === row.key || t.workType === row.key)?.stopAfter);
    const end = stages.indexOf(stage);
    const total = weight_.slice(0, end + 1).reduce((a, b) => a + b, 0);
    const inset = (i) => `${(weight_[i] / 2 / total) * 100}%`;
    return h('div', { class: 'pj-reach', 'data-key': row.key, style: small ? {} : { 'grid-template-columns': template(weight_) } },
      h('button', {
        type: 'button', class: `reach-bar${end < 0 ? ' unknown' : ''}`, 'data-key': `policy-${row.key}`, 'data-do': 'propose', 'data-kind': 'stop-line', 'data-row': row.key,
        // From the first station to the middle of the one it reaches.
        style: small ? {} : end < 0 ? { 'grid-column': '1 / 2' } : { 'grid-column': `1 / ${end + 2}`, 'margin-left': inset(0), 'margin-right': inset(end) },
        'aria-label': `${name}: ${stage ? `the loop goes as far as ${stage}` : `rung ${row.live}`}. Propose a change`,
        'data-tip': `${name}: rung ${row.live}${stage ? `, as far as ${stage}` : ''}. Press to propose a change`,
      }, h('span', null, name), h('em', null, stage ? `to ${stage}` : `rung ${row.live}`)),
      row.proposed ? h('span', { class: 'reach-proposed', style: small ? {} : { 'grid-column': `${Math.max(end, 0) + 2} / -1` } }, proposedMark(project, row)) : null);
  });
}

const tiers = (project) => project.stations.map((st) => h('div', { class: 'pj-tier', 'data-key': st.stage }, tierChips(project, st.stage, 'policy')));

function limits(project) {
  const all = open.view?.policy.limits || [];
  const source = open.view?.policy.source;
  const stations = new Set(project.stations.map((st) => st.stage));
  const elsewhere = [...new Set((open.view?.policy.tiers || []).map((row) => row.stage).filter((stage) => !stations.has(stage)))];
  if (!all.length && !source && !elsewhere.length) return null;
  return h('section', { class: 'pj-limits', 'data-key': 'limits', 'aria-label': 'Loop limits' },
    h('h3', null, 'Loop limits'),
    all.map((row) => h('span', { class: 'limit', 'data-key': row.key },
      h('button', { type: 'button', 'data-key': `policy-${row.key}`, 'data-do': 'propose', 'data-kind': 'limit', 'data-row': row.key, 'aria-label': `${row.key} is ${row.live}. Propose a change` },
        h('span', null, row.key.replaceAll('_', ' ')), h('b', null, row.live)),
      proposedMark(project, row))),
    elsewhere.map((stage) => h('span', { class: 'limit', 'data-key': `tier-${stage}` }, h('span', null, `${stage} runs on`), tierChips(project, stage, 'policy'))),
    source ? h('p', { class: 'dim', 'data-key': 'source' }, `Policy read from ${source}`) : null);
}

function offTheLine(project, now) {
  const faults = new Set(project.faults?.refs || []);
  const items = open.view.board.items.filter((item) => !item.station && !faults.has(item.ref));
  if (!items.length) return null;
  const groups = new Map();
  for (const item of items) groups.set(item.because, [...(groups.get(item.because) || []), item]);
  return h('section', { class: 'pj-off', 'data-key': 'off' },
    h('button', { type: 'button', class: 'pj-off-head', 'data-key': 'off-head', 'data-do': 'off', 'aria-expanded': open.off ? 'true' : 'false' },
      `${open.off ? '▾' : '▸'} Off the line · ${items.length}`),
    open.off ? [...groups].sort((a, b) => b[1].length - a[1].length).map(([because, list]) => h('div', { class: 'pj-group', 'data-key': because },
      h('h3', null, because, ' ', h('span', null, list.length)),
      h('ul', null, list.map((item) => h('li', { 'data-key': item.ref },
        h('button', { type: 'button', 'data-key': `off-${item.ref}`, 'data-act': 'record', 'data-project': project.id, 'data-ref': item.ref },
          h('b', null, item.ref), h('span', { dir: 'auto' }, item.title), sinceOf(item) ? h('em', null, age(now - Date.parse(sinceOf(item)))) : null)))))) : null);
}

/** The last pass in one sentence, in the words the loop recorded. */
function lastPass(project, now) {
  const { loop } = project;
  // Whether a pass is running follows from the runs, so nothing is said before they are read.
  if (project.records === 'reading') return 'Reading records…';
  if (project.records === 'failed') return 'Run records can’t be read: what runs here now is not known.';
  if (loop.state === 'unknown') return loop.error ? `What the loop is doing is not known: ${loop.error}.` : 'The loop is still being read.';
  if (loop.state === 'in-pass') return `A pass is running${loop.stagesNow.length ? ` at ${loop.stagesNow.join(' and ')}` : ''}.`;
  if (!loop.lastPass) return 'No pass recorded yet.';
  return `Last pass ${age(now - Date.parse(loop.lastPass.endedAt))} ago: ${loop.lastPass.because}.`;
}

export function draw(width) {
  const picture = ctx.picture();
  if (!picture.projects.length) return [h('p', { class: 'view-empty' }, 'No project yet.')];
  const project = picture.projects.find((p) => p.id === open?.id);
  if (!project) return [h('p', { class: 'view-empty' }, 'This project is no longer on the console.')];
  const now = ctx.now();
  const index = picture.projects.indexOf(project);
  const items = open.view?.board.items || [];
  const board = open.view?.board;
  const small = width < 1000;
  const widths = weights(project);
  const across = small ? {} : { style: { 'grid-template-columns': template(widths) } };
  const oldItems = board?.stale;
  return [
    h('header', { class: `pj-head l${index % 6}`, 'data-key': 'head' },
      h('div', { class: 'pj-title line-head', 'data-key': 'title' }, headRows({ ...project, faults: undefined, otherRuns: [], passes: [] }, index, now, { width: 300, link: false })),
      h('div', { class: 'pj-passes', 'data-key': 'passes' },
        passStrip(project.passes, clamp(width * 0.34, 240, 560), 40, { label: `Last ${project.passes.length} passes`, key: 'strip' }),
        h('p', { dir: 'auto', 'data-key': 'last' }, lastPass(project, now))),
      h('div', { class: 'pj-extras', 'data-key': 'extras' }, faultFlag(project, now), otherRuns(project, index, now),
        out(`https://github.com/${project.repo}`, 'GitHub ↗'),
        h('button', { type: 'button', class: 'link', 'data-key': 'reread', 'data-do': 'read-store', 'data-tip': 'Read the store again now' }, 'Read again'),
        picture.projects.length > 1 ? h('nav', { class: 'pj-switch', 'data-key': 'switch', 'aria-label': 'Projects' }, picture.projects.map((p, i) => h('button', {
          type: 'button', class: `bullet l${i % 6}`, 'data-key': p.id, 'data-go': `project/${encodeURIComponent(p.id)}`, 'aria-label': `Project ${p.name}`,
          'aria-current': p.id === project.id ? 'page' : undefined, 'data-tip': p.name,
        }, [...p.name][0].toUpperCase()))) : null)),
    open.error || oldItems ? h('p', { class: 'view-note bad', 'data-key': 'note', role: 'status' },
      open.error ? `The items could not be read: ${open.error}` : `The latest store read failed: the items are ${oldItems.ageSeconds ? `${age(oldItems.ageSeconds * 1000)} old` : 'older than shown'}.`) : null,
    open.said ? h('p', { class: 'view-note', 'data-key': 'said', role: 'status' }, open.said) : null,
    h('div', { class: `pj-grid l${index % 6}${loopClass(project)}`, 'data-key': 'grid' },
      small ? null : h('div', { class: 'pj-line', 'data-key': 'line', ...across }, project.stations.map((st, i) => station(project, st, i, now, small))),
      small ? null : h('div', { class: 'pj-tiers', 'data-key': 'tiers', role: 'group', 'aria-label': 'Who runs each stage', ...across }, tiers(project)),
      h('div', { class: 'pj-reaches', 'data-key': 'reaches', role: 'group', 'aria-label': 'How far each kind of work may go' }, reach(project, widths, small)),
      open.view
        ? h('div', { class: 'pj-columns', 'data-key': 'columns', ...across }, columns(project, now, small))
        // A read that failed is not one still under way.
        : open.error ? null : h('div', { class: 'loading', 'data-key': 'loading', 'aria-label': 'Reading the items' }, h('i'), h('i'), h('i'))),
    open.view && !items.length ? h('p', { class: 'view-empty', 'data-key': 'none' }, board.stale && !board.snapshotAt ? 'What is here is unknown until the store can be read.' : 'Nothing open in this store.') : null,
    open.view ? offTheLine(project, now) : null,
    limits(project),
    open.form ? h('div', { class: 'propose', 'data-key': open.form.key, role: 'dialog', 'aria-label': open.form.title, style: open.form.place },
      h('header', null, h('h2', null, open.form.title), h('button', { type: 'button', class: 'close', 'data-do': 'close-propose', 'aria-label': 'Close' }, '×')),
      keep('form', open.form.form)) : null,
  ];
}
