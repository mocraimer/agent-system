/* What a station holds, and pausing it. A small card beside the station. */
/* global window */
import { post, projectPath } from './api.js';
import { age, clamp, h } from './draw.js';
import { askWords, ENDED_AWAY, glyph, runFor, runName, runTimes, runWord, splitRuns } from './marks.js';

let ctx;
let open;

export function start(context) { ctx = context; }
export const isOpen = () => Boolean(open);
export function close() { open = undefined; }

export function show({ project, stage }, anchor) {
  open = { project, stage, rect: anchor.getBoundingClientRect(), opener: anchor.dataset.key, focus: true };
}
export const opener = () => open?.opener;

export async function click(element) {
  if (element.dataset.do !== 'pause') return;
  const at = open;
  if (at.busy) return;
  at.busy = true;
  const paused = element.dataset.paused === 'true';
  try {
    await post(projectPath(at.project, `console/stages/${at.stage}/${paused ? 'resume' : 'pause'}`));
    at.said = `${at.stage} ${paused ? 'resumed' : 'paused'}; the next pass reads it`;
    ctx.say(at.said);
    at.refused = undefined;
    await ctx.poll();
  } catch (error) {
    at.refused = error.message;
  }
  at.busy = false;
  if (open === at) ctx.render();
}

/** Runs no stage claims have a card of their own, without a station's controls. */
const OTHER = { stage: 'other', does: 'Runs no stage claims, such as an approved task or a CI repair', queued: [], blocked: [] };

const itemLink = (project, ref) => h('button', { type: 'button', class: 'link', 'data-key': `item-${ref}`, 'data-act': 'record', 'data-project': project.id, 'data-ref': ref }, ref);

/** The files a project's mark counts, as the console names them. */
function damaged(project, place) {
  return h('div', { class: 'pop', role: 'dialog', 'aria-label': `Damaged files on ${project.name}`, 'data-key': `${project.id}-damaged`, style: place },
    h('h2', null, 'Left out', h('span', null, project.name)),
    h('p', { class: 'does' }, 'These files are damaged, so nothing they hold is shown.'),
    h('ul', { class: 'pop-files', tabindex: 0 }, project.damaged.map((path) => h('li', null, path))),
    project.damaged.length < 5 ? null : h('p', { class: 'does' }, 'Five are named at most.'));
}

export function draw() {
  const project = ctx.picture()?.projects.find((p) => p.id === open.project);
  const st = open.stage === 'other' ? project && { ...OTHER, runs: project.otherRuns } : project?.stations.find((s) => s.stage === open.stage);
  if (!st && !(open.stage === 'damaged' && project)) return null;
  const now = ctx.now();
  const width = 288;
  const left = clamp(open.rect.left + open.rect.width / 2 - width / 2, 8, window.innerWidth - width - 8);
  const below = open.rect.bottom + 8;
  const above = window.innerHeight - open.rect.top + 8;
  const place = below < window.innerHeight * 0.6 ? { left, top: below, 'max-height': window.innerHeight - below - 8 } : { left, bottom: above, 'max-height': window.innerHeight - above - 8 };
  if (open.stage === 'damaged') return project.damaged ? damaged(project, place) : null;
  const pileRow = (pile, at, verb) => (pile ? h('button', { class: `pop-pile${at === 'held' ? ' held' : ''}`, type: 'button', 'data-act': 'pile', 'data-project': project.id, 'data-stage': st.stage, 'data-at': at },
    h('b', null, verb), h('span', null, pile.count === 1 ? pile.refs[0] : `${pile.count} items`)) : null);
  const { shown } = splitRuns(st.runs);
  const runRow = (run) => {
    const times = runTimes(run, now);
    const words = run.old ? [run.ref || run.title || run.id, 'as last read']
      : ENDED_AWAY.has(run.state) ? [run.ref || run.title || run.id, `${age(times.elapsed)} ago`]
      : [run.ref || run.title || 'run', runFor(run, times.elapsed), runWord(run, times) || times.over];
    return h('button', { class: `pop-run ${run.state}`, type: 'button', 'data-key': `pop-${run.id}`, 'data-act': 'run', 'data-project': project.id, 'data-run': run.id, 'aria-label': runName(run, now) },
      glyph(run.provider), h('span', { dir: 'auto' }, words.filter(Boolean).join(' · ')));
  };
  // What nobody knows the end of, newest first, under its count.
  const away = [['lost', 'lost'], ['uncertain', 'end unknown']].map(([state, word]) => {
    const list = st.runs.filter((run) => run.state === state && !shown.includes(run)).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    return list.length ? h('section', { class: 'pop-away', 'data-key': state, 'aria-label': `${list.length} ${word}` }, h('h3', null, `${list.length} ${word}`), list.map(runRow)) : null;
  });
  return h('div', { class: 'pop', role: 'dialog', 'aria-label': `${st.stage} on ${project.name}`, 'data-key': `${project.id}-${st.stage}`, style: place },
    h('h2', null, st.stage, h('span', null, project.name)),
    h('p', { class: 'does' }, st.does, st.beyondStop ? '. Past the stop-line: yours to do.' : ''),
    st.paused ? h('p', { class: 'pop-paused' }, `Paused by ${st.paused.by}, ${age(now - Date.parse(st.paused.at))} ago. Nothing new starts here.`) : null,
    pileRow(st.pile, 'pile', askWords(st.pile?.ask).verb),
    pileRow(st.held, 'held', 'Held'),
    shown.map(runRow),
    away,
    st.blocked.length ? h('ul', { class: 'pop-blocked', 'aria-label': 'Blocked' }, st.blocked.map((b) => h('li', null, itemLink(project, b.ref), h('span', { dir: 'auto' }, ` ${b.reason}`)))) : null,
    st.queued.length ? h('p', { class: 'pop-queued' }, h('b', null, 'Queued '), st.queued.slice(0, 12).flatMap((ref, i) => [i ? ', ' : '', itemLink(project, ref)]), st.queued.length > 12 ? ` and ${st.queued.length - 12} more` : '') : null,
    open.said ? h('p', { class: 'said', role: 'status' }, open.said) : null,
    open.refused ? h('p', { class: 'refusal', role: 'alert' }, open.refused) : null,
    project.loop.state === 'unknown' ? h('p', { class: 'pop-paused' },
      project.loop.error ? `Whether it is paused is not known: ${project.loop.error}.` : 'Whether it is paused is still being read.') : null,
    st.stage === 'other' || project.loop.state === 'unknown' ? null : h('button', { class: 'secondary', type: 'button', 'data-key': 'pause', 'data-do': 'pause', 'data-paused': st.paused ? 'true' : 'false' }, st.paused ? `Resume ${st.stage}` : `Pause ${st.stage}`));
}

export function afterDraw(root) {
  if (!open?.focus) return;
  const first = root.querySelector('[data-do="pause"], .pop-run, .pop-files');
  if (first) { open.focus = false; first.focus({ preventScroll: true }); }
}
