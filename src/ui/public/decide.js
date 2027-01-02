/*
 * The Decide panel: one pile, one item at a time, its evidence, and the action.
 * Every action goes inspect -> decision token -> act, as it always has; the
 * server says what is allowed and this draws what it said.
 */
import { api, post, projectPath, refused } from './api.js';
import { armed, fresh } from './arm.js';
import { age, h, HOUR, initial, keep, MINUTE, s, since } from './draw.js';
import { freezeForm, verdictFields } from './forms.js';
import { markdown } from './markdown.js';
import { lineClass } from './map.js';
import { actionWords, askWords, busyWords, doneWords, itemNumber, spinner } from './marks.js';
import * as notices from './notices.js';

const ALTERNATIVE = { 'apply-shaped': 'close-not-planned', 'apply-auto': 'close-not-planned' };
const EVIDENCE_HEADING = { review: 'Review and findings', proposal: 'Proposed scope', assessment: 'Assessment' };

let ctx;
let open;
/** What a decision that did not go through came back with, kept with its item. */
const refusals = new Map();
/** Items whose answer may have been posted: it is never called unsent after. */
const perhapsSent = new Set();
const itemKey = (project, ref) => `${project}|${ref}`;
/** Answers typed and not yet sent, for as long as the page lives. */
const drafts = new Map();
export const draft = (project, ref) => drafts.get(itemKey(project, ref)) || '';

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

/** The pile's items still to decide, keeping the one on screen, where it was, until it is moved past. */
function order() {
  const refs = (pileOf(projectOf())?.refs || []).filter((ref) => !open.done.has(ref));
  if (open.ref && !open.done.has(open.ref) && !refs.includes(open.ref)) refs.splice(open.position, 0, open.ref);
  return refs;
}

/** Set once the item on screen no longer waits where it was opened; where it waits now, if it still does. */
function gone() {
  if (!open.listed || open.busy?.ref === open.ref) return undefined;
  const project = projectOf();
  if (!project || pileOf(project)?.refs.includes(open.ref)) return undefined;
  const at = project.stations.find((st) => st.pile?.refs.includes(open.ref) || st.held?.refs.includes(open.ref))?.stage;
  return { stage: at };
}

export function show({ project, stage, at = 'pile', ref }) {
  open = { project, stage, at, ref: undefined, done: new Set(), view: undefined };
  const pile = pileOf(projectOf());
  if (!pile && !ref) return close();
  void readView();
  select(ref || pile.refs[0]);
}

/** The keyboard goes to the item's title, or with `toRow` stays on its row in the list. */
function select(ref, toRow = false) {
  const listed = pileOf(projectOf())?.refs || [];
  Object.assign(open, { ref, data: undefined, error: undefined, form: undefined, focusTitle: !toRow, focusRow: toRow, listed: listed.includes(ref), position: Math.max(0, listed.indexOf(ref)) });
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
    Object.assign(at, { data, revision, error: undefined, form: verdictFields(data.item.cards || []), arm: `decide ${fresh()}` });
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
export function polled() {
  if (!open) return;
  const revision = ctx.picture()?.revision;
  // A list read while the store could not be is read again once it can.
  const behind = open.view?.board.stale && projectOf()?.store.state === 'fresh';
  if ((open.viewRevision !== revision || behind) && Date.now() - open.viewRead > 4000) void readView();
  // Without a decision token there is nothing to protect, so a later read can only help.
  if (open.data && !open.data.actionToken && !gone() && open.revision !== revision) { open.revision = revision; void readItem(); }
}

function step(by, toRow) {
  const refs = order();
  if (refs.length < 2) return;
  select(refs[(Math.max(0, refs.indexOf(open.ref)) + by + refs.length) % refs.length], toRow);
}

async function act(action) {
  const at = open;
  const { ref, data, project } = at;
  if (at.busy || !data) return;
  const key = itemKey(project, ref);
  // Two projects can have the same number.
  const on = ` on ${ctx.picture()?.projects.find((p) => p.id === project)?.name || project}`;
  const what = `${actionWords(data.item.ask, action).label} ${ref}${on}`;
  const answers = data.item.action === 'answer-escalation' && action === 'answer-escalation';
  const text = drafts.get(key) || '';
  at.busy = { ref, action };
  refusals.delete(key);
  ctx.render();
  const refs = order();
  try {
    const verdict = at.form?.read();
    await post(projectPath(project, 'console/actions'), {
      ref, action, expected: data.actionToken,
      ...(answers ? { text } : {}),
      ...(verdict ? { verdict } : {}),
    });
    at.busy = undefined;
    if (answers && drafts.get(key) === text) drafts.delete(key);
    at.done.add(ref);
    notices.done(`${doneWords(action, ref)}${on}`);
    void ctx.poll();
    if (open !== at) return;
    // Someone who has already moved on keeps what they are reading.
    if (at.ref !== ref) return ctx.render();
    const rest = refs.filter((r) => r !== ref);
    select(rest[Math.min(Math.max(0, refs.indexOf(ref)), rest.length - 1)]);
  } catch (error) {
    at.busy = undefined;
    const known = refused(error);
    refusals.set(key, { message: error.message, known, action });
    if (answers && !known) perhapsSent.add(key);
    notices.missed(what, error);
    if (open === at) ctx.render();
  }
}

/** A person asked for it: the store itself is read before the item is. */
async function reread() {
  const at = open;
  refusals.delete(itemKey(at.project, at.ref));
  Object.assign(at, { data: undefined, error: undefined, form: undefined, focusTitle: true });
  ctx.render();
  await api(projectPath(at.project, 'console/view?refresh=wait')).then((view) => { at.view = view; }, () => {});
  if (open === at) await readItem();
}

export function click(element) {
  const what = element.dataset.do;
  if (what === 'act') void act(element.dataset.action);
  else if (what === 'jump') select(element.dataset.ref);
  else if (what === 'step') step(Number(element.dataset.by));
  else if (what === 'refresh') void reread();
  else if (what === 'record') ctx.openRecord(open.project, open.ref);
}

export function input(element) {
  if (!element.dataset.draft) return;
  const key = itemKey(open.project, element.dataset.draft);
  drafts.set(key, element.value);
  perhapsSent.delete(key);
}

/** J and K move through the pile from anywhere; the arrows only in its list, since elsewhere they scroll. */
export function key(event) {
  if (event.target.closest('input, textarea, select, summary, pre, .table-scroll')) return false;
  const inList = Boolean(event.target.closest('.pile'));
  const by = { j: 1, k: -1, ...(inList ? { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 } : {}) }[event.key];
  if (!by) return false;
  step(by, inList);
  return true;
}

export function afterDraw(root) {
  if (open?.focusRow) {
    const row = root.querySelector('.pile button[aria-current]');
    if (row) { open.focusRow = false; row.focus(); }
  }
  if (!open?.focusTitle) return;
  const title = root.querySelector('h1[tabindex]');
  if (!title) return;
  open.focusTitle = false;
  title.focus({ preventScroll: true });
  // On a short screen the column is what scrolls, and it is kept from one item to the next.
  const column = root.querySelector('.sheet-column');
  if (column) column.scrollTop = 0;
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
const DASH = 'M3 8h10';

const fact = (key, visual, value, label, tip) => h('li', { 'data-key': key, 'data-tip': tip }, visual, h('b', null, value), label ? h('span', null, label) : null);

const dots = (cls, n, filled = n) => h('span', { class: cls, 'aria-hidden': 'true' }, Array.from({ length: Math.min(n, 6) }, (_, i) => h('i', { class: i < filled ? 'on' : '' })));

/** The evidence as marks. Each is what the server read off a record; what no record says is not drawn. */
export function facts(data, item, now) {
  const out = [];
  const waited = since(item?.since, now);
  if (waited) out.push(fact('age', icon(CLOCK), waited, item.ask ? 'waiting' : 'here'));
  if (!data) return out;
  const marks = data.item.marks || {};
  if (typeof marks.findings === 'number') {
    out.push(fact('findings', marks.findings ? dots('finding-dots', marks.findings) : icon(TICK, 'ok'), String(marks.findings), marks.findings === 1 ? 'finding left' : 'findings left'));
  }
  const dependent = marks.independent === false || marks.independent === 'no';
  if (marks.reviewer || marks.independent !== undefined) {
    const model = String(marks.reviewer || 'review').split('/').at(-1);
    out.push(fact('reviewer', icon(dependent ? CROSS : TICK, dependent ? 'bad' : 'ok'), model,
      marks.independent === undefined ? 'reviewed' : dependent ? 'not independent' : 'independent', marks.reviewer ? `Reviewer: ${marks.reviewer}` : undefined));
  }
  if (marks.rounds?.allowed) {
    out.push(fact('rounds', dots('round-dots', marks.rounds.allowed, marks.rounds.used), `${marks.rounds.used} of ${marks.rounds.allowed}`, 'fix rounds'));
  }
  const failing = marks.failing || [];
  if (marks.checks === 'failing') {
    out.push(fact('checks', icon(CROSS, 'bad'), failing.length === 1 ? failing[0] : failing.length ? `${failing.length} checks` : 'checks', 'failing', failing.join(', ') || undefined));
  } else if (marks.checks === 'passing') out.push(fact('checks', icon(TICK, 'ok'), 'checks', 'pass'));
  else if (marks.checks === 'running') out.push(fact('checks', spinner('Checks are running'), 'checks', 'running'));
  else if (marks.checks === 'none') out.push(fact('checks', icon(DASH), 'no', 'checks'));
  const stop = data.item.stopAfter;
  if (stop) out.push(fact('stop', icon(BUFFER), stop, 'stop-line', `The loop goes as far as ${stop} with this kind of work`));
  return out;
}

/** A store text is read into the page once; a redraw keeps what was read. */
const parsed = new WeakMap();
const fingerprint = (text) => { let n = 0; for (let i = 0; i < text.length; i++) n = (Math.imul(n, 31) + text.charCodeAt(i)) | 0; return n; };
function prose(source, text) {
  let node = parsed.get(source);
  if (!node) parsed.set(source, node = h('div', { class: 'prose' }, markdown(text)));
  // Keyed by its comment and words: a text read again never stays on screen as what it was.
  return keep(`prose-${source.commentId ?? ''}-${fingerprint(text)}`, node);
}

export function documents(data, item) {
  const docs = [];
  if (data.question) docs.push({ key: 'question', heading: 'The question', source: data.question, text: data.question.text, at: data.question.at });
  if (data.fault) docs.push({ key: 'fault', heading: 'The fault', source: data.fault, text: data.fault.text });
  docs.push(...(data.evidence || []).map((evidence, i) => ({
    key: `${evidence.kind}-${i}`, heading: EVIDENCE_HEADING[evidence.kind] || 'Evidence', source: evidence, text: evidence.text,
    current: evidence.current, at: evidence.createdAt,
    // The text reads without the loop's markers, so what the review's marker states is said above it.
    note: evidence.kind === 'review' && data.review?.commentId === evidence.commentId ? data.review.marker : undefined,
  })));
  if (!docs.length && data.review) docs.push({ key: 'review', heading: 'Review and findings', source: data.review, text: data.review.text, note: data.review.marker });
  if (docs.length) {
    return docs.map((doc) => h('section', { class: 'document', 'data-key': `${item.ref}-${doc.key}`, 'aria-label': doc.heading },
      h('h2', null, doc.heading,
        doc.current === undefined ? null : h('span', { class: `currency ${doc.current === true ? 'yes' : doc.current === false ? 'no' : 'unknown'}` },
          doc.current === true ? 'current' : doc.current === false ? 'outdated' : 'not confirmed current'),
        doc.at ? h('span', { class: 'posted' }, `${age(ctx.now() - Date.parse(doc.at))} ago`) : null),
      doc.note ? h('p', { class: 'dim mono', 'data-key': 'note' }, doc.note) : null,
      prose(doc.source, doc.text)));
  }
  if (data.item.action === 'answer-escalation' && item.url) {
    return [h('p', { class: 'missing', 'data-key': `${item.ref}-question` }, h('a', { href: item.url, target: '_blank', rel: 'noopener noreferrer' }, 'Read the question on the ticket ↗'))];
  }
  // Only a decision that rests on a document says one is missing.
  if (!['apply-shaped', 'apply-auto', 'merge'].includes(data.item.action)) return [];
  return [h('p', { class: 'missing', 'data-key': `${item.ref}-missing` }, 'Current decision evidence is unavailable here. Do not treat this as a clean review. ',
    h('button', { type: 'button', class: 'link', 'data-do': 'refresh' }, 'Read the store again'))];
}

function refusal({ message, known, action }) {
  return h('div', { class: 'refusal', role: 'alert', 'data-key': 'refusal' },
    // A merge that is refused may still have run its check, so only the merge itself is denied.
    h('strong', null, known ? `Action refused · ${action === 'merge' ? 'nothing was merged' : 'nothing changed'}` : 'Not known whether this happened'),
    h('p', null, `${message} Read it again and try only if it is still current.`),
    h('button', { class: 'secondary', type: 'button', 'data-do': 'refresh' }, 'Read again'));
}

/** Why no decision can be taken now, in words. */
function unavailable(project) {
  if (ctx.offline()) return 'The console is not answering. Decisions wait until it does.';
  if (project.store.state === 'none') return 'The store has not been read yet. Decisions open after it is.';
  if (project.store.state === 'saved') return 'This is a saved copy from before the console started. Decisions open after the store is read.';
  if (project.store.state === 'failed' || open.view?.board.stale) return 'The latest store read failed, so what is shown is older. Decisions open after a good read.';
  return undefined;
}

const button = (cls, ask, action, disabled) => {
  const { label, note } = actionWords(ask, action);
  const running = open.busy?.ref === open.ref && open.busy.action === action;
  return h('button', { class: cls, type: 'button', 'data-key': `do-${action}`, 'data-do': 'act', 'data-once': true, 'data-action': action, disabled: disabled || !armed(open.arm) },
    running ? h('span', null, busyWords(action)) : [h('span', null, label), note ? [' ', h('small', null, note)] : null]);
};

/** The box an answer is typed in; kept, to read and copy, once it can no longer be sent. */
const answerBox = (unsent) => h('textarea', {
  'data-key': `answer-${open.ref}`, 'data-draft': open.ref, 'aria-label': unsent ? 'Your answer, kept here' : 'Answer posted on the ticket', placeholder: 'Your answer, posted on the ticket', rows: 3, dir: 'auto',
  readonly: unsent, value: draft(open.project, open.ref),
});

const unsentAnswer = () => (draft(open.project, open.ref)
  ? [h('p', { class: 'action-note', 'data-key': 'unsent' },
    perhapsSent.has(itemKey(open.project, open.ref)) ? 'Not known whether your answer was posted.' : 'Your answer is not sent.', ' It is kept here to read and copy.'), answerBox(true)]
  : []);

function actions(project, viewItem) {
  const { data, ref, busy } = open;
  const back = refusals.get(itemKey(open.project, ref));
  const left = gone();
  if (left) {
    // An item usually leaves because the action happened, so what is not known is still said.
    return [back && !back.known ? refusal(back) : null, h('p', { class: 'action-note gone', 'data-key': 'gone', role: 'status' }, 'No longer waiting for you.', left.stage ? ` It now waits at ${left.stage}.` : ''), ...unsentAnswer()].filter(Boolean);
  }
  if (!data) return [h('p', { class: 'action-note', 'data-key': 'wait' }, open.error ? 'Nothing can be decided until it is read.' : 'Reading the current evidence…'), ...unsentAnswer()];
  const item = data.item;
  const why = unavailable(project);
  const required = item.action === 'apply-shaped' ? 'proposal' : item.action === 'apply-auto' ? 'assessment' : null;
  const missing = required && !(data.evidence || []).some((e) => e.kind === required && e.text && e.current === true);
  const url = item.url || viewItem?.url;
  const out = [];
  if (back) out.push(refusal(back));
  if (why) out.push(h('p', { class: 'action-note bad', 'data-key': 'stale' }, why));
  else if (missing) {
    out.push(h('p', { class: 'action-note bad', 'data-key': 'missing' }, item.action === 'apply-auto'
      ? 'Assessment evidence is unavailable. Read the current assessment before granting auto. You can still close as not planned.'
      : 'The current proposal is unavailable. Read it before deciding; closing as not planned remains available.'));
  }
  if (!item.action) out.push(h('p', { class: 'action-note', 'data-key': 'none' }, `Nothing to decide here now: ${item.because}`));
  if (item.action === 'answer-escalation') out.push(answerBox(false));
  else out.push(...unsentAnswer());
  if (open.form?.node && item.action !== 'open' && !back) out.push(keep(`verdict-${ref}`, open.form.node));
  const ask = item.ask ?? viewItem?.ask ?? pileOf(project)?.ask;
  const buttons = [];
  if (item.action === 'open') {
    const { label, note } = actionWords(ask, 'open');
    buttons.push(h('a', { class: 'primary', 'data-key': 'open', href: url, target: '_blank', rel: 'noopener noreferrer' }, h('span', null, label), ' ', h('small', null, note)));
  } else if (item.action && !back) {
    buttons.push(button('primary', ask, item.action, Boolean(why || missing || busy)));
    const other = ALTERNATIVE[item.action];
    if (other) buttons.push(button('secondary', ask, other, Boolean(why || busy)));
  }
  if (url && item.action !== 'open') buttons.push(h('a', { class: 'out', 'data-key': 'github', href: url, target: '_blank', rel: 'noopener noreferrer' }, 'GitHub ↗'));
  out.push(h('div', { class: 'action-row', 'data-key': 'buttons', 'data-arm': open.arm }, buttons));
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
      h('button', { type: 'button', 'data-do': 'step', 'data-by': -1, 'aria-label': 'Previous in the pile', 'data-tip': 'Previous (K)' }, '‹'),
      h('span', null, `${position + 1} of ${refs.length}`),
      h('button', { type: 'button', 'data-do': 'step', 'data-by': 1, 'aria-label': 'Next in the pile', 'data-tip': 'Next (J)' }, '›')) : null,
    h('button', { type: 'button', class: 'close', 'data-key': 'close', 'data-act': 'close', 'aria-label': 'Close' }, '×'));

  if (!open.ref) {
    const left = picture.projects.reduce((n, p) => n + (p.waiting?.count ?? 0), 0);
    const uncounted = picture.projects.some((p) => !p.waiting);
    const unread = picture.projects.some((p) => p.store.state !== 'fresh');
    const nothing = uncounted ? 'Nothing else is known to wait; a project without a board is not counted.'
      : unread || ctx.offline() ? 'Nothing else is known to wait; not every store has been read just now.' : 'Nothing else waits for you.';
    return [top, h('div', { class: 'pile-done', 'data-key': 'done' },
      h('h1', { tabindex: -1, 'data-key': 'title' }, 'That pile is done'),
      left ? h('button', { class: 'primary', type: 'button', 'data-act': 'oldest' }, 'Next oldest') : h('p', null, nothing))];
  }

  const data = open.data;
  const viewItem = items.get(open.ref);
  const item = data?.item || viewItem;
  const ask = viewItem?.ask ?? pileOf(project)?.ask;
  const words = open.at === 'held' ? { question: 'You put a hold on this.' } : askWords(ask);
  const stage = viewItem?.station || open.stage;
  const title = item?.title || pileOf(project)?.title || open.ref;
  // Where the answer is a step outside this panel, say which.
  const next = (ask === 'look' || ask === 'settle-run') && item ? item.waitsFor || item.because : undefined;
  const sheet = h('div', { class: 'sheet', 'data-key': `sheet-${open.ref}`, tabindex: -1 },
    h('h1', { tabindex: -1, dir: 'auto', 'data-key': 'title' }, title),
    h('p', { class: 'question', 'data-key': 'question' }, words.question),
    open.at === 'faults' || !stage ? null : h('div', { 'data-key': 'mini' }, miniLine(project, stage)),
    h('ul', { class: 'facts', 'data-key': 'facts', 'aria-label': 'Evidence' }, facts(data, viewItem, now)),
    next ? h('div', { class: 'look', 'data-key': 'look' }, h('h2', null, ask === 'look' ? 'What to look at' : 'What to do'), h('p', { dir: 'auto' }, next)) : null,
    item?.because && item.because !== next ? h('p', { class: 'because', 'data-key': 'because', dir: 'auto' }, item.because) : null,
    open.error ? h('div', { class: 'refusal', role: 'alert', 'data-key': 'error' }, h('p', null, `Evidence unavailable: ${open.error}.`), h('button', { class: 'secondary', type: 'button', 'data-do': 'refresh' }, 'Read again')) : null,
    data ? documents(data, item) : h('div', { class: 'loading', 'data-key': 'loading', 'aria-label': 'Reading the evidence' }, h('i'), h('i'), h('i')),
    data ? h('div', { class: 'more-about', 'data-key': `about-${open.ref}` },
      h('details', { 'data-key': 'freeze' }, h('summary', null, 'Freeze as case'), h('div', { 'data-keep': true }, freezeForm(project, data.item))),
      h('button', { class: 'link', type: 'button', 'data-key': 'record', 'data-do': 'record' }, 'Full record')) : null);
  return [top,
    h('div', { class: `panel-body${refs.length > 1 ? ' with-pile' : ''}`, 'data-key': 'body' },
      refs.length > 1 ? pileList(refs, items, now) : null,
      h('div', { class: 'sheet-column', 'data-key': 'column' }, sheet,
        h('footer', { class: 'panel-actions', 'data-key': 'actions' }, actions(project, viewItem))))];
}
