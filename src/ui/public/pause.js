/*
 * Pausing and resuming a stage, the one way everywhere it is offered: a press
 * asks, the confirm acts, and what became of it is said on the page.
 */
/* global document */
import { post, projectPath } from './api.js';
import { armed, fresh } from './arm.js';
import { h } from './draw.js';
import * as notices from './notices.js';

let ctx;
/** The one question open: which button asked, and what. */
let asking;

export function start(context) { ctx = context; }
export function close() { asking = undefined; }

const idOf = (where, project, stage) => `${where}|${project}|${stage}`;
export const isAsked = (where, project, stage) => asking?.id === idOf(where, project, stage);

/** What a Pause or Resume button carries, wherever it stands. */
export const asks = (where, project, stage, paused) => ({
  'data-do': 'pause-ask', 'data-once': true, 'data-where': where, 'data-project': project, 'data-stage': stage, 'data-paused': paused ? 'true' : 'false',
  'aria-expanded': isAsked(where, project, stage) ? 'true' : 'false',
});

export function confirm(where, project, stage) {
  if (!isAsked(where, project, stage)) return null;
  const { paused, busy, refused, key } = asking;
  const verb = paused ? 'Resume' : 'Pause';
  return h('div', { class: `confirm-pause in-${where}`, 'data-key': 'confirm', role: 'alertdialog', 'aria-label': `${verb} ${stage}?` },
    h('p', null, paused ? `Resume ${stage}? The loop may start work there again.` : `Pause ${stage}? Nothing new starts there; runs under way finish.`),
    refused ? h('p', { class: 'refusal', role: 'alert' }, refused) : null,
    h('div', { 'data-arm': key },
      h('button', { type: 'button', class: 'primary', 'data-key': 'yes', 'data-do': 'pause-yes', 'data-once': true, disabled: busy || !armed(key) }, busy ? `${paused ? 'Resuming' : 'Pausing'}…` : verb),
      h('button', { type: 'button', class: 'secondary', 'data-key': 'keep', 'data-do': 'pause-keep', 'data-once': true }, 'Cancel')));
}

/** Close the question and put the keyboard back on the button that asked it. */
export function escape() {
  if (!asking) return false;
  const { where, project, stage } = asking;
  asking = undefined;
  ctx.render();
  document.querySelector(`[data-do="pause-ask"][data-where="${where}"][data-project="${project}"][data-stage="${stage}"]`)?.focus();
  return true;
}

async function act() {
  const at = asking;
  if (!at || at.busy) return;
  const { project, stage, paused } = at;
  const name = ctx.picture()?.projects.find((p) => p.id === project)?.name || project;
  at.busy = true;
  at.refused = undefined;
  ctx.render();
  try {
    await post(projectPath(project, `console/stages/${stage}/${paused ? 'resume' : 'pause'}`));
    notices.done(`${paused ? 'Resumed' : 'Paused'} ${stage} on ${name}; the next pass reads it`);
    if (asking === at) asking = undefined;
    await ctx.poll();
    ctx.changed();
  } catch (error) {
    at.busy = false;
    at.refused = error.message;
    notices.failed(`${paused ? 'Resume' : 'Pause'} ${stage} on ${name}`, error.message);
  }
  ctx.render();
}

export function click(element) {
  const { do: what, where, project, stage, paused } = element.dataset;
  if (what === 'pause-yes') return void act();
  if (what === 'pause-keep') return void escape();
  if (isAsked(where, project, stage)) return void escape();
  asking = { id: idOf(where, project, stage), where, project, stage, paused: paused === 'true', key: `pause ${fresh()}`, focus: true };
  ctx.render();
}

/** The question opens with the keyboard on the answer that changes nothing. */
export function afterDraw() {
  if (!asking?.focus) return;
  const keep = [...document.querySelectorAll('[data-do="pause-keep"]')].find((node) => node.getClientRects().length);
  if (!keep) return;
  asking.focus = false;
  keep.focus();
}
