/*
 * Everything recorded about one item, a merged pull request too: where it
 * stands, the evidence, its scorecards and verdicts, the attempts and the build
 * that made them, what this kind of work has earned, and freezing it as a case.
 */
import { api, projectPath } from './api.js';
import { documents, draft, facts } from './decide.js';
import { age, h, initial } from './draw.js';
import { fileList, toggleFile } from './files.js';
import { freezeForm } from './forms.js';
import { lineClass } from './map.js';
import { spinner } from './marks.js';

let ctx;
let open;

export function start(context) { ctx = context; }
export const isOpen = () => Boolean(open);
export function close() { open = undefined; }
export const selected = () => (open ? { project: open.project } : undefined);

export function show({ project, ref }) {
  open = { project, ref, files: new Map(), texts: new Map(), raw: false, focusTitle: true };
  void read();
}

/** Once things have moved, the record is read again: its item moves with them. */
export function polled() {
  if (open && open.revision !== ctx.picture()?.revision && Date.now() - open.triedAt > 15_000) void read();
}

async function read() {
  const at = open;
  if (at.reading) return;
  at.reading = true;
  at.revision = ctx.picture()?.revision;
  at.triedAt = Date.now();
  try {
    const [data, view] = await Promise.all([
      api(projectPath(at.project, `console/inspect?ref=${encodeURIComponent(at.ref)}`)),
      api(projectPath(at.project, 'console/view')).catch(() => undefined),
    ]);
    // Files are one run's: a newer run starts with none listed and none open, and a read still out fills the old map.
    if (data.run?.id !== at.data?.run?.id) Object.assign(at, { evidence: undefined, evidenceError: undefined, texts: new Map() });
    Object.assign(at, { data, error: undefined, readAt: ctx.now(), verdicts: (view?.board.verdicts || []).filter((v) => data.item.cards.includes(v.cardId)) });
    if (open === at) ctx.render();
    if (data.run) {
      // A list that could not be read is not an empty one.
      try {
        at.evidence = (await api(`/api/evidence/runs/${encodeURIComponent(data.run.id)}`)).files || [];
        at.evidenceError = undefined;
      } catch (error) {
        at.evidenceError = error.message;
      }
    }
  } catch (error) {
    at.error = error.message;
  }
  at.reading = false;
  if (open === at) ctx.render();
}

async function readFile(file) {
  const at = open;
  await toggleFile(at.texts, file);
  if (open === at) ctx.render();
}

export function click(element) {
  const what = element.dataset.do;
  if (what === 'file') return void readFile(element.dataset);
  if (what === 'raw') open.raw = !open.raw;
  else if (what === 'refresh') { open.error = undefined; void read(); }
  else if (what === 'decide') {
    const { station, held } = open.data.item;
    return ctx.openDecide({ project: open.project, stage: station, at: held ? 'held' : 'pile', ref: open.ref }, element);
  }
  ctx.render();
}

export function afterDraw(root) {
  if (!open?.focusTitle) return;
  const title = root.querySelector('h1[tabindex]');
  if (title && (open.data || open.error)) {
    open.focusTitle = false;
    title.focus({ preventScroll: true });
  }
}

const section = (key, heading, ...children) => h('section', { 'data-key': key }, h('h2', null, heading), ...children);
const nothing = (words) => h('p', { class: 'dim' }, words);
const STATUS = { passed: 'ok', completed: 'ok', success: 'ok', failed: 'bad', error: 'bad' };
const chip = (word) => h('span', { class: `status ${STATUS[word] || ''}` }, word);
const tally = (t) => `${t.accepted} · ${t['rework-needed']} · ${t.rejected}`;

function scorecards(data, verdicts) {
  if (!data.cards.length) return nothing('No scorecard is about this item yet.');
  return h('ul', { class: 'cards-list' }, data.cards.map((c) => h('li', { 'data-key': c.id },
    h('p', null, h('b', null, c.loop?.stage || 'run'), ` ${c.tier} `, chip(c.finalStatus), h('span', { class: 'posted' }, `${age(ctx.now() - Date.parse(c.createdAt))} ago`)),
    h('p', { class: 'mono dim' }, c.id, ' · prompt ', c.prompt ? `${c.prompt.template} ${c.prompt.short}` : 'not recorded'),
    h('p', { class: 'dim' }, c.checks.length ? c.checks.map((k) => `${k.name}: ${k.outcome}`).join(', ') : 'no checks recorded'),
    verdicts.filter((v) => v.cardId === c.id).map((v) => h('p', { class: `verdict-line ${v.source}`, 'data-key': `${v.source}-${v.detail}` },
      h('span', { class: `source ${v.source}` }, v.source), ` ${v.verdict}${v.superseded ? ', superseded and kept' : ''}`, h('span', { class: 'dim' }, ` ${v.detail}`))))));
}

function attempts(data) {
  if (!data.attempts?.length) return nothing('No recorded attempt for this item.');
  return h('ul', { class: 'cards-list' }, data.attempts.map((run) => h('li', { 'data-key': run.id },
    h('p', null, h('b', { class: 'mono' }, run.id), ' runtime ', chip(run.status), ' delivery ', chip(run.delivery?.status || 'unknown'),
      run.delivery?.source === 'operator-attested' ? ' attested by the operator, not automatic proof' : ''),
    h('p', { class: 'dim' }, `${run.delivery?.by ? `Attested by ${run.delivery.by}. ` : ''}${run.delivery?.reason || 'No verified delivery recorded.'}`),
    h('p', { class: 'mono dim' }, `build ${run.build?.digest || 'unknown'} · dispatched ${run.runtimeDispatched === undefined ? 'unknown' : run.runtimeDispatched ? 'yes' : 'no'}`))));
}

function trust(data) {
  const { trust: t } = data;
  const columns = ['Stage', 'Runs', 'Independent', 'Reviews', 'Findings', 'Fix rounds (PRs cleaned)', 'Escalations', 'Merges to dev', 'Derived ✓ · ↻ · ✗', 'Explicit ✓ · ↻ · ✗'];
  return [
    h('p', null, h('b', null, `Stop-line in force: rung ${t.stopLine}`), h('span', { class: 'dim' }, ` · ${t.stopLineSource}`)),
    t.rows.length ? h('div', { class: 'table-scroll', tabindex: 0 }, h('table', { class: 'records' },
      h('thead', null, h('tr', null, columns.map((c) => h('th', null, c)))),
      h('tbody', null, t.rows.map((r) => h('tr', { 'data-key': r.stage }, [r.stage, r.runs, r.independentReviews, r.reviews, r.findings, `${r.fixRounds} (${r.pullsCleaned})`, r.escalations, r.mergesToDev, tally(r.verdicts.derived), tally(r.verdicts.explicit)].map((v) => h('td', null, v)))))))
      : nothing('No scorecard records loop work of this type yet.'),
    h('p', { class: 'dim' }, 'Counts only. Derived verdicts are read from what was done on GitHub; explicit ones are what you said. Neither is folded into the other.'),
  ];
}

function files(data) {
  if (!data.run) return nothing('No run recorded for this item.');
  const list = open.evidence?.length ? fileList(open.evidence, open.texts) : null;
  if (open.evidenceError) {
    return [h('p', { class: 'refusal', role: 'alert', 'data-key': 'unlisted' }, `The files of run ${data.run.id} could not be read: ${open.evidenceError}`),
      h('button', { type: 'button', class: 'secondary', 'data-key': 'retry', 'data-do': 'refresh' }, 'Try again'), list];
  }
  if (!open.evidence) return spinner('Reading the run’s files');
  return list || nothing(`Run ${data.run.id} left no file.`);
}

export function draw() {
  const picture = ctx.picture();
  const project = picture?.projects.find((p) => p.id === open.project);
  if (!project) return [];
  const index = picture.projects.indexOf(project);
  const { data } = open;
  const top = h('header', { class: 'panel-top', 'data-key': 'top' },
    h('span', { class: `bullet ${lineClass(index)}`, 'aria-hidden': 'true' }, initial(project.name)),
    h('span', { class: 'panel-where', dir: 'auto' }, `${project.name} · ${open.ref} · record`),
    h('button', { type: 'button', class: 'close', 'data-key': 'close', 'data-act': 'close', 'aria-label': 'Close' }, '×'));
  if (!data) {
    return [top, h('div', { class: 'sheet', 'data-key': 'sheet' }, open.error
      ? [h('h1', { tabindex: -1 }, open.ref), h('p', { class: 'refusal', role: 'alert' }, `The record could not be read: ${open.error}`),
        h('button', { type: 'button', class: 'secondary', 'data-do': 'refresh' }, 'Try again')]
      : h('div', { class: 'loading', 'aria-label': 'Reading the record' }, h('i'), h('i'), h('i')))];
  }
  const { item } = data;
  const evidence = documents(data, item);
  const unsent = draft(project.id, open.ref);
  return [top, h('div', { class: 'panel-body', 'data-key': 'body' }, h('div', { class: 'sheet-column', 'data-key': 'column' },
    h('div', { class: 'sheet record', 'data-key': `sheet-${open.ref}`, tabindex: -1 },
      open.error ? h('p', { class: 'refusal', role: 'alert', 'data-key': 'stale' }, `Could not be read again: ${open.error}. What is shown was read ${age(ctx.now() - open.readAt)} ago.`) : null,
      h('h1', { tabindex: -1, dir: 'auto', 'data-key': 'title' }, item.title),
      h('p', { class: 'standing', 'data-key': 'standing' }, h('b', null, item.column), h('span', { dir: 'auto' }, ` · ${item.because}`)),
      item.waitsFor ? h('p', { class: 'dim', 'data-key': 'waits' }, `Waits for ${item.waitsFor}`) : null,
      data.itemAge ? h('p', { class: 'dim', 'data-key': 'age' }, `Opened ${age(ctx.now() - Date.parse(data.itemAge))} ago${item.updatedAt ? `, updated ${age(ctx.now() - Date.parse(item.updatedAt))} ago` : ''}`) : null,
      h('p', { class: 'record-links', 'data-key': 'links' },
        item.action && item.station && item.action !== 'open' ? h('button', { type: 'button', class: 'primary', 'data-do': 'decide' }, 'Decide') : null,
        h('a', { href: item.url, target: '_blank', rel: 'noopener noreferrer' }, 'GitHub ↗')),
      unsent ? section('unsent', 'Your answer, not sent', h('textarea', { 'aria-label': 'Your answer, not sent', readonly: true, rows: 4, dir: 'auto', value: unsent })) : null,
      h('ul', { class: 'facts', 'data-key': 'facts', 'aria-label': 'Evidence' }, facts(data, item, ctx.now())),
      h('div', { class: 'record-docs', 'data-key': 'docs' }, evidence.length ? evidence : nothing('No current proposal, assessment or review is recorded for it.')),
      section('cards', 'Scorecards and verdicts', scorecards(data, open.verdicts)),
      section('files', 'Files of the newest run', files(data)),
      section('attempts', 'Attempts and build',
        h('p', { class: data.buildIdentity?.loadedMatchesDisk === false ? 'refusal' : 'dim' }, data.buildIdentity?.loadedMatchesDisk === false
          ? 'The running build differs from the files on disk. Check the loaded identity before drawing a conclusion.'
          : 'Loaded and selected build identities are reported separately; unknown is not a match.'),
        attempts(data),
        h('button', { type: 'button', class: 'link', 'data-do': 'raw', 'aria-expanded': open.raw ? 'true' : 'false' }, open.raw ? 'Hide raw' : 'Show raw'),
        open.raw ? h('pre', { class: 'output', tabindex: 0 }, JSON.stringify(data.buildIdentity || {}, null, 2)) : null),
      section('trust', `What ${data.trust.workType} has earned`, trust(data)),
      item.leftOut ? null : h('details', { 'data-key': 'freeze' }, h('summary', null, 'Freeze as case'),
        h('p', { class: 'dim' }, 'Pins this item’s inputs with the outcome you expect into a new frozen suite version, to replay against another prompt or tier.'),
        h('div', { 'data-keep': true }, freezeForm(project, item))))))];
}
