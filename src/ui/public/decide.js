/*
 * The Decide panel: one pile, one item at a time, its evidence, and the action.
 * Every action goes inspect -> decision token -> act, as it always has; the
 * server says what is allowed and this draws what it said.
 */
import { api, post, projectPath } from './api.js';
import { age, h, HOUR, initial, MINUTE, s, since } from './draw.js';
import { freezeForm, verdictFields } from './forms.js';
import { markdown } from './markdown.js';
import { lineClass } from './map.js';
import { askWords, itemNumber } from './marks.js';

export const ACTION_LABEL = {
  'apply-shaped': 'Apply shaped', 'apply-auto': 'Apply auto', merge: 'Merge now',
  'close-not-planned': 'Close as not planned', 'close-completed': 'Close as completed', 'release-claim': 'Release claim',
  'dismiss-fault': 'Dismiss fault', 'answer-escalation': 'Send answer', open: 'Open on GitHub',
};
const ALTERNATIVE = { 'apply-shaped': 'close-not-planned', 'apply-auto': 'close-not-planned' };
const EVIDENCE_HEADING = { review: 'Review and findings', proposal: 'Proposed scope', assessment: 'Assessment' };

let ctx;
let open;

export function start(context) { ctx = context; }
export const isOpen = () => Boolean(open);
export const selected = () => (open ? { project: open.project, stage: open.stage, at: open.at } : undefined);
export function close() { open = undefined; }

const projectOf = () => ctx.picture()?.projects.find((p) => p.id === open.project);

function pileOf(project) {
  if (!project) return undefined;
  if (open.at === 'faults') return project.faults;
  const station = project.stations.find((st) => st.stage === open.stage);
  return open.at === 'held' ? station?.held : station?.pile;
}

/** The pile's items still to decide, keeping the one on screen until it is moved past. */
function order() {
  const refs = (pileOf(projectOf())?.refs || []).filter((ref) => !open.done.has(ref));
  if (open.ref && !open.done.has(open.ref) && !refs.includes(open.ref)) refs.unshift(open.ref);
  return refs;
}

export function show({ project, stage, at = 'pile', ref }) {
  open = { project, stage, at, ref: undefined, done: new Set(), drafts: new Map(), view: undefined, said: undefined };
  const pile = pileOf(projectOf());
  if (!pile) return close();
  void readView();
  select(ref || pile.refs[0]);
}

function select(ref) {
  Object.assign(open, { ref, data: undefined, error: undefined, refusal: undefined, form: undefined, focusTitle: true });
  if (ref) void readItem();
  ctx.render();
}

async function readItem() {
  const at = open;
  const { ref, project } = at;
  const revision = ctx.picture()?.revision;
  try {
    const data = await api(projectPath(project, `console/inspect?ref=${encodeURIComponent(ref)}`));
    if (open !== at || at.ref !== ref || data.item.ref !== ref) return;
    Object.assign(at, { data, revision, error: undefined, form: verdictFields(data.item.cards || []) });
  } catch (error) {
    if (open !== at || at.ref !== ref) return;
    at.error = error.message;
  }
  ctx.render();
}

async function readView() {
  const at = open;
  at.viewRevision = ctx.picture()?.revision;
  at.viewRead = Date.now();
  try {
    const view = await api(projectPath(at.project, 'console/view'));
    if (open !== at) return;
    at.view = view;
  } catch {
    // The list then shows numbers without titles; the item's own read says what failed.
  }
  if (open === at) ctx.render();
}

/** The picture moved. Evidence on screen stays as read: acting on something unseen must be refused, not allowed. */
export function changed() {
  if (!open) return;
  const revision = ctx.picture()?.revision;
  if (open.viewRevision !== revision && Date.now() - open.viewRead > 4000) void readView();
  // Without a decision token there is nothing to protect, so a later read can only help.
  if (open.data && !open.data.actionToken && open.revision !== revision) { open.revision = revision; void readItem(); }
}

function step(by) {
  const refs = order();
  if (refs.length < 2) return;
  open.said = undefined;
  select(refs[(Math.max(0, refs.indexOf(open.ref)) + by + refs.length) % refs.length]);
}

async function act(action) {
  const at = open;
  const { ref, data, project } = at;
  if (at.busy || !data) return;
  at.busy = true;
  at.refusal = undefined;
  ctx.render();
  const refs = order();
  try {
    const verdict = at.form?.read();
    const result = await post(projectPath(project, 'console/actions'), {
      ref, action, expected: data.actionToken,
      ...(data.item.action === 'answer-escalation' && action === 'answer-escalation' ? { text: at.drafts.get(ref) || '' } : {}),
      ...(verdict ? { verdict } : {}),
    });
    at.busy = false;
    at.drafts.delete(ref);
    at.done.add(ref);
    void ctx.poll();
    if (open !== at) return;
    at.said = `${ref}: ${result.data.did}`;
    ctx.say(at.said);
    const rest = refs.filter((r) => r !== ref);
    select(rest[Math.min(Math.max(0, refs.indexOf(ref)), rest.length - 1)]);
  } catch (error) {
    at.busy = false;
    if (open !== at || at.ref !== ref) return;
    at.refusal = error.message;
    ctx.render();
  }
}

export function click(element) {
  const what = element.dataset.do;
  if (what === 'act') void act(element.dataset.action);
  else if (what === 'jump') { open.said = undefined; select(element.dataset.ref); }
  else if (what === 'step') step(Number(element.dataset.by));
  else if (what === 'refresh') { select(open.ref); void readView(); }
  else if (what === 'record') ctx.openRecord(open.project, open.ref);
}

export function input(element) {
  if (element.dataset.draft) open.drafts.set(element.dataset.draft, element.value);
}

export function key(event) {
  if (event.target.closest('input, textarea, select, summary, pre, .table-scroll')) return false;
  const by = { j: 1, ArrowDown: 1, ArrowRight: 1, k: -1, ArrowUp: -1, ArrowLeft: -1 }[event.key];
  if (!by) return false;
  step(by);
  return true;
}

export function afterDraw(root) {
  if (!open?.focusTitle) return;
  const title = root.querySelector('h1[tabindex]');
  if (!title) return;
  open.focusTitle = false;
  title.focus({ preventScroll: true });
}

/* ---------------------------------------------------------------- drawing */

/** Where the item is, on a small copy of its line. */
function miniLine(project, stage) {
  const stations = project.stations;
  const step_ = 44;
  const x = (i) => 22 + i * step_;
  const current = stations.findIndex((st) => st.stage === stage);
  const beyond = stations.findIndex((st) => st.beyondStop);
  const stop = beyond > 0 ? x(beyond) - step_ / 2 : undefined;
  return s('svg', {
    class: `mini ${lineClass(ctx.picture().projects.indexOf(project))}`, viewBox: `0 0 ${x(stations.length - 1) + 22} 40`, role: 'img',
    'aria-label': `At ${stage}${project.stopAfter ? `. By default the loop goes as far as ${project.stopAfter}` : ''}`,
  },
  s('line', { class: 'mini-track', x1: x(0), x2: stop ?? x(stations.length - 1), y1: 12, y2: 12 }),
  stop === undefined ? null : [s('line', { class: 'mini-past', x1: stop, x2: x(stations.length - 1), y1: 12, y2: 12 }), s('rect', { class: 'mini-stop', x: stop - 2, y: 3, width: 4, height: 18, rx: 1 })],
  stations.map((st, i) => [
    s('circle', { class: i === current ? 'mini-here' : 'mini-station', cx: x(i), cy: 12, r: i === current ? 8 : 4 }),
    s('text', { class: i === current ? 'here' : '', x: x(i), y: 35 }, st.stage),
  ]));
}

const icon = (path, cls = '') => s('svg', { class: `icon ${cls}`, width: 16, height: 16, viewBox: '0 0 16 16', 'aria-hidden': 'true' }, s('path', { d: path }));
const CLOCK = 'M8 1.8a6.2 6.2 0 1 0 0 12.4A6.2 6.2 0 0 0 8 1.8ZM8 4.5V8l2.4 1.6';
const TICK = 'M2.5 8.5 6.2 12 13.5 4';
const CROSS = 'M3.5 3.5l9 9M12.5 3.5l-9 9';
const BUFFER = 'M1 8h7M10 2.5v11M13 8h2';

const fact = (key, visual, value, label, tip) => h('li', { 'data-key': key, 'data-tip': tip }, visual, h('b', null, value), label ? h('span', null, label) : null);

/** The evidence as marks. Each is read straight off a record; what no record says is not drawn. */
function facts(data, item, now) {
  const out = [];
  const waited = since(item?.since, now);
  if (waited) out.push(fact('age', icon(CLOCK), waited, 'waiting'));
  if (!data) return out;
  const marker = data.review?.marker || '';
  const findings = /\bfindings=(\d+)/.exec(marker)?.[1];
  if (findings !== undefined) {
    const n = Number(findings);
    out.push(fact('findings', n ? h('span', { class: 'finding-dots', 'aria-hidden': 'true' }, Array.from({ length: Math.min(n, 6) }, () => h('i'))) : icon(TICK, 'ok'),
      String(n), n === 1 ? 'finding left' : 'findings left'));
  }
  const reviewer = /\breviewer=(\S+)/.exec(marker)?.[1];
  const independent = /\bindependent=(yes|no)/.exec(marker)?.[1];
  if (reviewer || independent) {
    const [, model] = String(reviewer || '').split('/');
    out.push(fact('reviewer', icon(independent === 'no' ? CROSS : TICK, independent === 'no' ? 'bad' : 'ok'), model || reviewer || 'review',
      independent === 'no' ? 'not independent' : 'independent', reviewer ? `Reviewer: ${reviewer}` : undefined));
  }
  const checks = (data.cards || []).filter((c) => c.checks?.length).at(-1)?.checks || [];
  for (const check of checks.slice(0, 3)) {
    const passed = /^(pass|passed|success|ok)$/i.test(check.outcome);
    out.push(fact(`check-${check.name}`, icon(passed ? TICK : CROSS, passed ? 'ok' : 'bad'), check.name, check.outcome));
  }
  if (typeof data.trust?.stopLine === 'number') {
    out.push(fact('stop', icon(BUFFER), `rung ${data.trust.stopLine}`, 'stop-line', `${data.trust.workType}: ${data.trust.stopLineSource}`));
  }
  return out;
}

function documents(data, item) {
  const docs = (data.evidence || []).map((evidence, i) => ({
    key: `${evidence.kind}-${i}`, heading: EVIDENCE_HEADING[evidence.kind] || 'Evidence', text: evidence.text,
    current: evidence.current, at: evidence.createdAt,
  }));
  if (!docs.length && data.review) docs.push({ key: 'review', heading: 'Review and findings', text: data.review.text });
  if (docs.length) {
    return docs.map((doc) => h('section', { class: 'document', 'data-key': `${item.ref}-${doc.key}`, 'aria-label': doc.heading },
      h('h2', null, doc.heading,
        doc.current === undefined ? null : h('span', { class: `currency ${doc.current === true ? 'yes' : doc.current === false ? 'no' : 'unknown'}` },
          doc.current === true ? 'current' : doc.current === false ? 'outdated' : 'not confirmed current'),
        doc.at ? h('span', { class: 'posted' }, `${age(ctx.now() - Date.parse(doc.at))} ago`) : null),
      h('div', { class: 'prose', 'data-keep': true }, markdown(doc.text))));
  }
  // The question itself is on the ticket; the console's records do not carry it.
  if (data.item.action === 'answer-escalation' && item.url) {
    return [h('p', { class: 'missing', 'data-key': `${item.ref}-question` }, h('a', { href: item.url, target: '_blank', rel: 'noopener noreferrer' }, 'Read the question on the ticket ↗'))];
  }
  // Only a decision that rests on a document says one is missing.
  if (!['apply-shaped', 'apply-auto', 'merge'].includes(data.item.action)) return [];
  return [h('p', { class: 'missing', 'data-key': `${item.ref}-missing` }, 'Current decision evidence is unavailable here. Refresh the store read before deciding; do not treat this as a clean review.')];
}

function refusal(message) {
  return h('div', { class: 'refusal', role: 'alert', 'data-key': 'refusal' },
    h('strong', null, 'Action refused · nothing changed'),
    h('p', null, `${message} Refresh the evidence and try again only if it is still current.`),
    h('button', { class: 'secondary', type: 'button', 'data-do': 'refresh' }, 'Refresh evidence'));
}

function actions(project, viewItem) {
  const { data, ref, busy } = open;
  if (!data) return [h('p', { class: 'action-note', 'data-key': 'wait' }, open.error ? 'No action was taken.' : 'Reading the current evidence…')];
  const item = data.item;
  const stale = project.store.state === 'failed' || Boolean(open.view?.board.stale);
  const required = item.action === 'apply-shaped' ? 'proposal' : item.action === 'apply-auto' ? 'assessment' : null;
  const missing = required && !(data.evidence || []).some((e) => e.kind === required && e.text && e.current === true);
  const url = item.url || viewItem?.url;
  const out = [];
  if (open.refusal) out.push(refusal(open.refusal));
  if (stale) out.push(h('p', { class: 'action-note bad', 'data-key': 'stale' }, 'Actions are unavailable while the store read is stale. Refresh after the connection recovers.'));
  else if (missing) {
    out.push(h('p', { class: 'action-note bad', 'data-key': 'missing' }, item.action === 'apply-auto'
      ? 'Assessment evidence is unavailable. Refresh Inspect or read the current assessment before granting auto. You can still close as not planned.'
      : 'The current proposal is unavailable. Refresh to read it before deciding; closing as not planned remains available.'));
  }
  if (!item.action) out.push(h('p', { class: 'action-note', 'data-key': 'none' }, `Nothing to decide here now: ${item.because}`));
  if (item.action === 'answer-escalation') {
    out.push(h('textarea', {
      'data-key': `answer-${ref}`, 'data-draft': ref, 'aria-label': 'Answer posted on the ticket', placeholder: 'Your answer, posted on the ticket', rows: 3, dir: 'auto',
      value: open.drafts.get(ref) || '',
    }));
  }
  if (open.form?.node && item.action !== 'open' && !open.refusal) out.push(h('div', { 'data-key': `verdict-${ref}`, 'data-keep': true }, open.form.node));
  const buttons = [];
  if (item.action === 'open') {
    buttons.push(h('a', { class: 'primary', 'data-key': 'open', href: url, target: '_blank', rel: 'noopener noreferrer' }, 'Open for human decision ↗'));
  } else if (item.action && !open.refusal) {
    buttons.push(h('button', {
      class: 'primary', type: 'button', 'data-key': `do-${item.action}`, 'data-do': 'act', 'data-action': item.action, disabled: stale || missing || busy,
    }, ACTION_LABEL[item.action]));
    const other = ALTERNATIVE[item.action];
    if (other) buttons.push(h('button', { class: 'secondary', type: 'button', 'data-key': `do-${other}`, 'data-do': 'act', 'data-action': other, disabled: stale || busy }, ACTION_LABEL[other]));
  }
  if (url && item.action !== 'open') buttons.push(h('a', { class: 'out', 'data-key': 'github', href: url, target: '_blank', rel: 'noopener noreferrer' }, 'GitHub ↗'));
  out.push(h('div', { class: 'action-row', 'data-key': 'buttons' }, buttons));
  return out;
}

function pileList(refs, items, now) {
  const ages = refs.map((ref) => (items.get(ref)?.since ? now - Date.parse(items.get(ref).since) : 0));
  const longest = Math.max(HOUR, ...ages);
  const floor = 10 * MINUTE;
  return h('nav', { class: 'pile', 'data-key': 'pile', 'aria-label': 'Items in this pile' },
    h('ul', null, refs.map((ref, i) => h('li', { 'data-key': ref },
      h('button', {
        type: 'button', 'data-do': 'jump', 'data-ref': ref, 'aria-current': ref === open.ref ? 'true' : undefined,
        'aria-label': `${ref} ${items.get(ref)?.title || ''}${ages[i] ? `, waiting ${age(ages[i])}` : ''}`,
      },
      h('span', { class: 'pile-number' }, itemNumber(ref)),
      h('span', { class: 'pile-age' }, ages[i] ? age(ages[i]) : ''),
      h('span', { class: 'pile-title', dir: 'auto' }, items.get(ref)?.title || ''),
      h('span', { class: 'pile-bar', 'aria-hidden': 'true' }, ages[i] ? h('i', { style: { width: `${Math.max(4, Math.log(Math.max(ages[i], floor) / floor) / Math.log(longest / floor) * 100)}%` } }) : null))))));
}

export function draw() {
  const picture = ctx.picture();
  const project = projectOf();
  if (!project) return [];
  const now = ctx.now();
  const items = new Map((open.view?.board.items || []).map((item) => [item.ref, item]));
  const refs = order();
  const index = picture.projects.indexOf(project);
  const position = refs.indexOf(open.ref);
  const top = h('header', { class: 'panel-top', 'data-key': 'top' },
    h('span', { class: `bullet ${lineClass(index)}`, 'aria-hidden': 'true' }, initial(project.name)),
    h('span', { class: 'panel-where', dir: 'auto' }, project.name, open.ref ? ` · ${open.ref}` : ''),
    refs.length > 1 ? h('span', { class: 'pager', 'data-key': 'pager' },
      h('button', { type: 'button', 'data-do': 'step', 'data-by': -1, 'aria-label': 'Previous in the pile', 'data-tip': 'Previous (K or ↑)' }, '‹'),
      h('span', null, `${position + 1} of ${refs.length}`),
      h('button', { type: 'button', 'data-do': 'step', 'data-by': 1, 'aria-label': 'Next in the pile', 'data-tip': 'Next (J or ↓)' }, '›')) : null,
    h('button', { type: 'button', class: 'close', 'data-key': 'close', 'data-act': 'close', 'aria-label': 'Close' }, '×'));

  if (!open.ref) {
    const left = picture.projects.reduce((n, p) => n + p.waiting.count, 0);
    return [top, h('div', { class: 'pile-done', 'data-key': 'done' },
      open.said ? h('p', { class: 'said' }, open.said) : null,
      h('h1', { tabindex: -1, 'data-key': 'title' }, 'That pile is done'),
      left ? h('button', { class: 'primary', type: 'button', 'data-act': 'oldest' }, 'Next oldest') : h('p', null, 'Nothing else waits for you.'))];
  }

  const data = open.data;
  const viewItem = items.get(open.ref);
  const item = data?.item || viewItem;
  const ask = viewItem?.ask ?? pileOf(project)?.ask;
  const words = open.at === 'held' ? { question: 'You put a hold on this.' } : askWords(ask);
  const stage = viewItem?.station || open.stage;
  const title = item?.title || pileOf(project)?.title || open.ref;
  const look = ask === 'look' && item;
  const sheet = h('div', { class: 'sheet', 'data-key': `sheet-${open.ref}`, tabindex: -1 },
    open.said ? h('p', { class: 'said', 'data-key': 'said' }, open.said) : null,
    h('h1', { tabindex: -1, dir: 'auto', 'data-key': 'title' }, title),
    h('p', { class: 'question', 'data-key': 'question' }, words.question),
    open.at === 'faults' || !stage ? null : h('div', { 'data-key': 'mini' }, miniLine(project, stage)),
    h('ul', { class: 'facts', 'data-key': 'facts', 'aria-label': 'Evidence' }, facts(data, viewItem, now)),
    look ? h('div', { class: 'look', 'data-key': 'look' }, h('h2', null, 'What to look at'), h('p', { dir: 'auto' }, item.waitsFor || item.because)) : null,
    item?.because && !look ? h('p', { class: 'because', 'data-key': 'because', dir: 'auto' }, item.because) : null,
    open.error ? h('div', { class: 'refusal', role: 'alert', 'data-key': 'error' }, h('p', null, `Evidence unavailable: ${open.error}. Refresh to retry; no action was taken.`), h('button', { class: 'secondary', type: 'button', 'data-do': 'refresh' }, 'Refresh evidence')) : null,
    data ? documents(data, item) : h('div', { class: 'loading', 'data-key': 'loading', 'aria-label': 'Reading the evidence' }, h('i'), h('i'), h('i')),
    data ? h('div', { class: 'more-about', 'data-key': `about-${open.ref}` },
      h('details', { 'data-key': 'freeze' }, h('summary', null, 'Freeze as case'), h('div', { 'data-keep': true }, freezeForm(project.id, data.item))),
      h('button', { class: 'link', type: 'button', 'data-key': 'record', 'data-do': 'record' }, 'Full record')) : null);
  return [top,
    h('div', { class: `panel-body${refs.length > 1 ? ' with-pile' : ''}`, 'data-key': 'body' },
      refs.length > 1 ? pileList(refs, items, now) : null,
      h('div', { class: 'sheet-column', 'data-key': 'column' }, sheet,
        h('footer', { class: 'panel-actions', 'data-key': 'actions' }, actions(project, viewItem))))];
}
