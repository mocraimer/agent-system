/* What a station holds, and pausing it. A small card beside the station. */
/* global window */
import { post, projectPath } from './api.js';
import { age, clamp, h, span } from './draw.js';
import { askWords, glyph, runName, runTimes, runWord } from './marks.js';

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

const itemUrl = (project, ref) => `https://github.com/${project.repo}/${ref.startsWith('PR ') ? 'pull' : 'issues'}/${ref.replace(/\D/g, '')}`;
const outLink = (project, ref) => h('a', { href: itemUrl(project, ref), target: '_blank', rel: 'noopener noreferrer' }, ref);

export function draw() {
  const project = ctx.picture()?.projects.find((p) => p.id === open.project);
  const st = project?.stations.find((s) => s.stage === open.stage);
  if (!st) return null;
  const now = ctx.now();
  const width = 288;
  const left = clamp(open.rect.left + open.rect.width / 2 - width / 2, 8, window.innerWidth - width - 8);
  const below = open.rect.bottom + 8;
  const above = window.innerHeight - open.rect.top + 8;
  const place = below < window.innerHeight * 0.6 ? { left, top: below, 'max-height': window.innerHeight - below - 8 } : { left, bottom: above, 'max-height': window.innerHeight - above - 8 };
  const pileRow = (pile, at, verb) => (pile ? h('button', { class: `pop-pile${at === 'held' ? ' held' : ''}`, type: 'button', 'data-act': 'pile', 'data-project': project.id, 'data-stage': st.stage, 'data-at': at },
    h('b', null, verb), h('span', null, pile.count === 1 ? pile.refs[0] : `${pile.count} items`)) : null);
  return h('div', { class: 'pop', role: 'dialog', 'aria-label': `${st.stage} on ${project.name}`, 'data-key': `${project.id}-${st.stage}`, style: place },
    h('h2', null, st.stage, h('span', null, project.name)),
    h('p', { class: 'does' }, st.does, st.beyondStop ? '. Past the stop-line: yours to do.' : ''),
    st.paused ? h('p', { class: 'pop-paused' }, `Paused by ${st.paused.by}, ${age(now - Date.parse(st.paused.at))} ago. Nothing new starts here.`) : null,
    pileRow(st.pile, 'pile', askWords(st.pile?.ask).verb),
    pileRow(st.held, 'held', 'Held'),
    st.runs.map((run) => {
      const times = runTimes(run, now);
      return h('button', { class: 'pop-run', type: 'button', 'data-act': 'run', 'data-project': project.id, 'data-run': run.id, 'aria-label': runName(run, now) },
        glyph(run.provider), [run.ref || 'run', span(times.elapsed), runWord(run, times) || times.over].filter(Boolean).join(' · '));
    }),
    st.blocked.length ? h('ul', { class: 'pop-blocked', 'aria-label': 'Blocked' }, st.blocked.map((b) => h('li', null, outLink(project, b.ref), h('span', { dir: 'auto' }, ` ${b.reason}`)))) : null,
    st.queued.length ? h('p', { class: 'pop-queued' }, h('b', null, 'Queued '), st.queued.slice(0, 12).flatMap((ref, i) => [i ? ', ' : '', outLink(project, ref)]), st.queued.length > 12 ? ` and ${st.queued.length - 12} more` : '') : null,
    open.said ? h('p', { class: 'said', role: 'status' }, open.said) : null,
    open.refused ? h('p', { class: 'refusal', role: 'alert' }, open.refused) : null,
    h('button', { class: 'secondary', type: 'button', 'data-key': 'pause', 'data-do': 'pause', 'data-paused': st.paused ? 'true' : 'false' }, st.paused ? `Resume ${st.stage}` : `Pause ${st.stage}`));
}

export function afterDraw(root) {
  if (!open?.focus) return;
  const first = root.querySelector('[data-do="pause"]');
  if (first) { open.focus = false; first.focus({ preventScroll: true }); }
}
