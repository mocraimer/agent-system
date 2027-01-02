/* global window, document, localStorage */
/* Start, session, polling, the views and the panels; focus and scroll survive every update. */
import { api, connect } from './api.js';
import { rearm, settle } from './arm.js';
import { age, clock, clockDay, h, patch } from './draw.js';
import { BAND_HOURS, drawBand } from './band.js';
import * as decide from './decide.js';
import { drawGauges } from './gauges.js';
import { drawKey } from './key.js';
import { drawMap, geometry, oldestWaiting } from './map.js';
import { ENDED_AWAY } from './marks.js';
import * as improve from './improve.js';
import * as more from './more.js';
import * as notices from './notices.js';
import * as pause from './pause.js';
import * as project from './project.js';
import * as record from './record.js';
import * as run from './run.js';
import * as station from './station.js';
import { drawStrips } from './strips.js';
import * as time from './time.js';

const $ = (selector) => document.querySelector(selector);
const mapEl = $('#map');
const railEl = $('#rail');
const bandEl = $('#band');
const panelEl = $('#panel');
const popEl = $('#pop');
const keyEl = $('#key');
const tipEl = $('#tip');
const narrow = window.matchMedia('(max-width: 700px)');
/** A live read that has no answer by now counts as none; an action is never cut off. */
const LIVE_LIMIT_MS = 10_000;

let picture;
let history;
let skew = 0;
let failures = 0;
let connected = false;
/** The view on screen: its name and, for a project, which one. */
let route = { view: 'map' };
/** A view asked for before there was a picture to show it from, or an old address that opens a decision. */
let due = {};
let keyOpen = false;
let returnTo;

const now = () => Date.now() + skew;
const offline = () => failures >= 3;

/** A run from records that can no longer be read: that it was there is known, nothing about it now, not even its age. */
const asLastRead = (run) => ({ ...run, old: true, state: ENDED_AWAY.has(run.state) ? run.state : 'old', usual: undefined, doing: undefined, lastHeardAt: undefined, canStop: false });

/**
 * One project, claiming no more than is known of it. Its runs are old news when their records can't be
 * read, or when the console itself stopped answering at `readUntil`; a loop that is unknown says nothing of them.
 */
function asKnown(project, readUntil) {
  const old = project.records === 'failed' || readUntil !== undefined;
  const unsure = project.loop.state === 'unknown';
  if (!old && !unsure) return project;
  return {
    ...project,
    readUntil,
    loop: unsure ? { state: 'unknown', error: project.loop.error, stagesNow: [], lastPass: project.loop.lastPass, stall: project.loop.stall } : { ...project.loop, stagesNow: [] },
    stations: project.stations.map((st) => ({ ...st, paused: unsure ? undefined : st.paused, runs: old ? st.runs.map(asLastRead) : st.runs })),
    otherRuns: old ? project.otherRuns.map(asLastRead) : project.otherRuns,
  };
}

/**
 * The picture as it may be shown. While the console does not answer, nothing read
 * earlier claims to be current: the stores read as old and the loops as unknown.
 */
let shownPicture;
function current() {
  if (!picture) return picture;
  const off = offline();
  if (shownPicture?.of !== picture || shownPicture.off !== off) {
    const projects = picture.projects.map((p) => (!off ? p : {
      ...p,
      // A store never read stays so: there is nothing of it to call old.
      store: p.store.state === 'none' ? p.store : { ...p.store, state: 'failed', refreshing: false, error: 'The console is not answering' },
      loop: { state: 'unknown', error: 'The console is not answering', stagesNow: [], stall: p.loop.stall },
    }));
    const readUntil = off ? Date.parse(picture.at) : undefined;
    shownPicture = { of: picture, off, picture: { ...picture, projects: projects.map((p) => asKnown(p, readUntil)) } };
  }
  return shownPicture.picture;
}

const VIEWS = { project, time, improve, more };
const context = {
  picture: current,
  history: () => history,
  now,
  render,
  poll,
  offline,
  go,
  /** Something the view on screen was read with has changed. */
  changed: () => VIEWS[route.view]?.changed?.(),
  openRecord(projectId, ref) { openPanel(document.activeElement, () => record.show({ project: projectId, ref })); },
  openDecide(args, element) { openPanel(element, () => decide.show(args)); },
  openRun(args, element) { openPanel(element, () => run.show(args)); },
};
const PANELS = [decide, run, record];
for (const module of [...PANELS, station, pause, ...Object.values(VIEWS)]) module.start(context);
const panel = () => PANELS.find((module) => module.isOpen());
const viewElement = () => $(`#${route.view}-view`);

/* ---------------------------------------------------------------- drawing */

function header() {
  const button = $('#waiting');
  const projects = current()?.projects || [];
  button.hidden = !projects.length;
  if (button.hidden) return;
  const count = projects.reduce((n, p) => n + (p.waiting?.count ?? 0), 0);
  const unread = projects.every((p) => p.store.state === 'none');
  // A project without a board has no number to add: the total says it is a part.
  const missing = projects.filter((p) => !p.waiting);
  const unknown = missing.length === projects.length;
  const total = `${count}${missing.length ? '+' : ''}`;
  const oldest = oldestWaiting(projects);
  const waited = oldest ? age(now() - Date.parse(oldest.at)) : undefined;
  // A count out of an older read says of when it is.
  const countedAt = projects.filter((p) => p.waiting && p.store.state !== 'fresh').map((p) => p.store.readAt).filter(Boolean).sort()[0];
  // That nothing waits is said only of stores that have just been read.
  const behind = projects.filter((p) => p.store.state !== 'fresh');
  const readAt = behind.map((p) => p.store.readAt).filter(Boolean).sort()[0];
  const nothing = !behind.length ? 'Nothing waits for you' : readAt ? `Not known since ${clockDay(readAt, now())}` : 'What waits is not known';
  button.disabled = unread || count === 0;
  button.classList.toggle('none', button.disabled);
  const why = missing.length && !unread && !unknown ? `At least ${count} wait for you: ${missing.map((p) => p.name).join(' and ')} has no board to count` : undefined;
  for (const name of ['aria-label', 'data-tip']) {
    if (why) button.setAttribute(name, why);
    else button.removeAttribute(name);
  }
  patch(button, unread ? h('span', { 'data-key': 'unread' }, 'Store not read yet')
    : unknown ? h('span', { 'data-key': 'unknown' }, 'What waits is not known')
      : count === 0 && !missing.length ? h('span', { 'data-key': 'nothing' }, nothing)
        : [h('b', { 'data-key': 'count' }, total), h('span', { 'data-key': 'words', class: 'waiting-words' }, total === '1' ? 'waits for you' : 'wait for you'),
          countedAt ? h('span', { 'data-key': 'as-of', class: 'waiting-oldest as-of' }, `as of ${clockDay(countedAt, now())}`)
            : waited ? h('span', { 'data-key': 'oldest', class: 'waiting-oldest' }, `oldest ${waited}`) : null]);
  document.title = count ? `(${total}) Agent system control` : 'Agent system control';
}

function banner() {
  const el = $('#offline');
  el.hidden = !offline();
  if (!el.hidden) el.textContent = `Console not answering${picture ? `. What is shown was read at ${clock(picture.at)} and may have changed` : ''}. Trying again.`;
}

/** A panel starts below the shelf, whatever height its words take. */
function shelve() {
  document.body.classList.toggle('panel-open', Boolean(panel()));
  document.body.style.setProperty('--shelf', `${$('#shelf').offsetHeight}px`);
}

/**
 * On a narrower window an open panel covers the map instead of squeezing it;
 * the line it is about stays in full above it.
 */
function coveredProject() {
  const open = panel();
  const { innerWidth: width, innerHeight: height } = window;
  if (!open || width <= 700 || width >= 1280 || height < 640) return undefined;
  return open.selected?.()?.project;
}

function drawHome(covered) {
  const shown = current();
  if (!shown) return;
  const { windows, windowsReading: reading, windowsError: error } = shown;
  const projects = covered ? shown.projects.filter((p) => p.id === covered) : shown.projects;
  const at = now();
  const small = narrow.matches;
  document.body.classList.toggle('narrow', small);
  patch(railEl, drawGauges(windows, at, { horizontal: small, reading, error }));
  railEl.hidden = !windows.length && !reading && !error;
  bandEl.hidden = !projects.length;
  bandEl.classList.toggle('many', projects.length > 3);
  const width = mapEl.clientWidth;
  const height = mapEl.clientHeight;
  // A hidden or collapsing window has nothing to lay out.
  if (width < 200) return;
  const offset = covered ? shown.projects.findIndex((p) => p.id === covered) : 0;
  if (small) patch(mapEl, projects.length ? drawStrips({ width, projects, now: at }) : drawMap({ width, height, projects, now: at }));
  else patch(mapEl, drawMap({ width, height, projects, now: at, selected: decide.selected(), offset }));
  if (projects.length && !covered) {
    patch(bandEl, drawBand({ history, projects, now: at, width: bandEl.clientWidth, left: small ? 40 : geometry(width).LW }));
  }
}

/** A short or narrow window says that there is more below, and how much of it waits. */
function hintBelow() {
  const hint = $('#below');
  hint.hidden = true;
  if (!connected || panel() || keyOpen || (window.innerHeight >= 700 && window.innerWidth >= 700)) return;
  const scroller = [document.scrollingElement, mapEl, viewElement()].find((el) => el && !el.closest('[hidden]') && el.scrollHeight - el.clientHeight - el.scrollTop > 40 && window.getComputedStyle(el).overflowY !== 'hidden');
  if (!scroller) return;
  const floor = window.innerHeight - 12;
  const waiting = [...$('#main').querySelectorAll('[data-act="pile"]')].filter((el) => el.getClientRects().length && el.getBoundingClientRect().top > floor).length;
  hint.hidden = false;
  hint.textContent = waiting ? `↓ ${waiting} more waiting below` : '↓ more below';
  hint.onclick = () => scroller.scrollBy({ top: scroller.clientHeight * 0.8, behavior: 'smooth' });
}

let drawing = false;
function render() {
  if (drawing || !connected) return;
  drawing = true;
  header();
  banner();
  shelve();
  const open = panel();
  panelEl.hidden = !open;
  const covered = coveredProject();
  // The map and the time axis redraw to the room beside a panel; the other views keep their width under it.
  document.body.classList.toggle('with-panel', Boolean(open) && (route.view === 'map' || route.view === 'time'));
  document.body.classList.toggle('covered', Boolean(covered));
  if (route.view === 'map') drawHome(covered);
  else if (picture) {
    const root = viewElement();
    const module = VIEWS[route.view];
    patch(root, module.draw(root.clientWidth));
    module.afterDraw?.(root);
  }
  patch(panelEl, open ? open.draw() : []);
  open?.afterDraw(panelEl);
  // What a panel covers cannot be reached by the keyboard either.
  const covers = Boolean(open) && !covered && panelEl.offsetWidth >= window.innerWidth - 100;
  $('#main').inert = covers;
  $('header.bar').inert = covers && narrow.matches;
  const pop = station.isOpen() ? station.draw() : null;
  popEl.hidden = !pop;
  patch(popEl, pop);
  if (pop) station.afterDraw(popEl);
  if (tipOwner && !tipOwner.isConnected) hideTip();
  hintBelow();
  drawing = false;
  settle(render);
  pause.afterDraw();
}

/* ---------------------------------------------------------------- polling */

let timer;
let polling;
let historyRead = 0;
let historyRevision;

/** After a start the first reads end at any moment: ask often until they have, but not for ever. */
const OPENING = { everyMs: 250, times: 40 };
let opening = OPENING.times;
const beingRead = () => picture && (picture.windowsReading || picture.projects.some((p) => p.records === 'reading' || p.store.state === 'none' || (p.store.state === 'saved' && p.store.refreshing)));

async function readHistory() {
  const stale = Date.now() - historyRead;
  if (stale < 5000 || (stale < 60_000 && historyRevision === picture.revision)) return;
  historyRead = Date.now();
  historyRevision = picture.revision;
  try {
    history = await api(`/api/history?hours=${BAND_HOURS}`);
    render();
  } catch {
    historyRevision = undefined;
  }
}

function poll() {
  // One request at a time: a caller during a read gets that read.
  polling ||= (async () => {
    window.clearTimeout(timer);
    try {
      const answer = await api(`/api/live${picture ? `?since=${encodeURIComponent(picture.revision)}` : ''}`, { signal: window.AbortSignal.timeout(LIVE_LIMIT_MS) });
      skew = Date.parse(answer.at) - Date.now();
      failures = 0;
      picture = answer.unchanged ? { ...picture, at: answer.at } : answer;
      // Each decides for itself whether it has something to read again; a read skipped now is made on a later poll.
      for (const module of [...PANELS, ...Object.values(VIEWS)]) if (module === VIEWS[route.view] || module.isOpen?.()) module.polled?.();
      void readHistory();
    } catch (error) {
      if (error.status === 401) return disconnected(error);
      failures++;
      opening = OPENING.times;
    }
    polling = undefined;
    render();
    const wait = failures ? Math.min(30_000, 1000 * 2 ** failures) : document.hidden ? 15_000 : beingRead() && opening-- > 0 ? OPENING.everyMs : 2000;
    timer = window.setTimeout(poll, wait);
  })();
  return polling;
}

function disconnected(error) {
  polling = undefined;
  connected = false;
  closeEverything();
  window.clearTimeout(timer);
  const box = $('#connect');
  box.hidden = false;
  $('#main').hidden = true;
  panelEl.hidden = true;
  popEl.hidden = true;
  $('#waiting').hidden = true;
  $('#below').hidden = true;
  box.replaceChildren(h('h2', null, 'Connect to the local UI'), h('p', null, error.message),
    h('p', { class: 'dim' }, 'Use the bootstrap URL printed by agentsys ui. Setup and configuration remain CLI-only.'));
}

async function begin() {
  try {
    await connect();
  } catch (error) {
    return disconnected(error);
  }
  connected = true;
  opening = OPENING.times;
  $('#connect').hidden = true;
  $('#main').hidden = false;
  // A new session re-reads what is already on screen.
  due.show = true;
  await poll();
  arrive();
}

/* ---------------------------------------------------------------- views and panels */

/** Addresses, the old page's included, to the view that now holds what they held. */
const ADDRESSES = {
  '': 'map', map: 'map', board: 'map', inbox: 'map', project: 'project', activity: 'project', steer: 'project',
  time: 'time', improve: 'improve', more: 'more', inspect: 'more', advanced: 'more',
};

function readAddress() {
  const [name, ...rest] = window.location.hash.slice(1).split('/');
  const view = ADDRESSES[name] || 'map';
  const arg = rest.length ? decodeURIComponent(rest.join('/')) : name === 'inspect' ? 'records' : undefined;
  setView({ view, arg });
  if (name === 'inbox') due.oldest = true;
  arrive();
}

/** What could not be done before there was a picture. */
function arrive() {
  if (!picture || !connected) return;
  if (due.show) { due.show = false; VIEWS[route.view]?.show(route.arg); render(); }
  if (due.oldest) { due.oldest = false; openOldest($('#waiting')); }
}

function setView(next) {
  const moved = next.view !== route.view || next.arg !== route.arg;
  route = next;
  for (const button of document.querySelectorAll('.views [data-go]')) {
    if (button.dataset.go === route.view) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  for (const name of ['map', ...Object.keys(VIEWS)]) $(`#${name}-view`).hidden = name !== route.view;
  if (!moved) return;
  closeEverything();
  due.show = true;
}

function go(path) {
  window.history.pushState(null, '', path === 'map' ? window.location.pathname : `#${path}`);
  readAddress();
  render();
  window.scrollTo(0, 0);
}

/** The one in sight: a hidden view can hold another with the same key, as the band does a run of Time. */
const focusKey = (key, root = document) => key && [...root.querySelectorAll(`[data-key="${window.CSS.escape(key)}"]`)].find((el) => el.getClientRects().length)?.focus();

function closeKey() {
  if (!keyOpen) return;
  keyOpen = false;
  keyEl.hidden = true;
  $('#key-button').setAttribute('aria-expanded', 'false');
}

function closePanel() {
  if (!panel()) return;
  for (const module of PANELS) module.close();
  render();
  focusKey(returnTo);
  // The opener may be gone with the last item of its pile.
  if (document.activeElement === document.body) $('#waiting').focus();
}

function closeEverything() {
  closeKey();
  station.close();
  pause.close();
  $('#main').inert = false;
  $('header.bar').inert = false;
  for (const module of PANELS) module.close();
}

/** Open a panel over the map, remembering where the keyboard was. */
function openPanel(element, open) {
  if (!panel()) returnTo = element.dataset.key || station.opener();
  station.close();
  pause.close();
  closeKey();
  hideTip();
  for (const module of PANELS) module.close();
  open();
  render();
}

function openPile(element) {
  const { project, stage, at = 'pile', ref } = element.dataset;
  openPanel(element, () => decide.show({ project, stage, at, ref }));
}

function openOldest(element) {
  const { projects } = current();
  const oldest = oldestWaiting(projects) || { project: projects.find((p) => p.waiting?.count) };
  const { project: holder, ref } = oldest;
  if (!holder) return;
  if (route.view !== 'map') go('map');
  const holds = (pile) => pile && (!ref || pile.refs.includes(ref));
  let target;
  for (const st of holder.stations) {
    if (holds(st.pile)) target ||= { stage: st.stage, at: 'pile' };
    else if (holds(st.held)) target ||= { stage: st.stage, at: 'held' };
  }
  if (holds(holder.faults)) target ||= { at: 'faults' };
  if (target) openPanel(element, () => decide.show({ project: holder.id, ref, ...target }));
}

/** The panel or view an event happened in. */
const owner = (element) => (popEl.contains(element) ? station : panelEl.contains(element) ? panel() : VIEWS[route.view]);

document.addEventListener('click', (event) => {
  const element = event.target.closest('[data-act], [data-do], [data-go]');
  if (!element) {
    if (station.isOpen() && !popEl.contains(event.target)) { station.close(); pause.close(); render(); }
    if (keyOpen && !keyEl.firstChild.contains(event.target)) closeKey();
    return;
  }
  const { act, do: doing, go: to, once } = element.dataset;
  // The second click of a pair was aimed at what the first one replaced: it never acts.
  if (once !== undefined && event.detail > 1) return;
  if (to) return go(to);
  if (doing?.startsWith('pause-')) return pause.click(element);
  if (doing) return void owner(element)?.click(element);
  if (act === 'pile') openPile(element);
  else if (act === 'oldest') openOldest(element);
  else if (act === 'run') openPanel(element, () => run.show({ project: element.dataset.project, run: element.dataset.run }));
  else if (act === 'record') openPanel(element, () => record.show({ project: element.dataset.project, ref: element.dataset.ref }));
  else if (act === 'dismiss') notices.dismiss(Number(element.dataset.id));
  else if (act === 'station') {
    closeKey();
    pause.close();
    station.show(element.dataset, element);
    hideTip();
    render();
  } else if (act === 'close') closePanel();
  else if (act === 'key') {
    if (keyOpen) { closeKey(); focusKey('key-button'); return; }
    station.close();
    keyOpen = true;
    patch(keyEl, drawKey());
    keyEl.hidden = false;
    $('#key-button').setAttribute('aria-expanded', 'true');
    keyEl.querySelector('.close').focus();
    render();
  } else if (act === 'theme') switchTheme();
});

for (const type of ['input', 'change']) document.addEventListener(type, (event) => owner(event.target)?.input?.(event.target));

document.addEventListener('keydown', (event) => {
  // A held Enter must not act twice, on this item or the next.
  if (event.key === 'Enter' && event.repeat) return event.preventDefault();
  if (event.key === 'Escape') {
    hideTip();
    if (keyOpen) { closeKey(); focusKey('key-button'); }
    else if (pause.escape()) return;
    else if (!panel() && !station.isOpen() && VIEWS[route.view]?.escape?.()) return;
    else if (station.isOpen()) {
      const back = station.opener();
      station.close();
      render();
      focusKey(back);
    } else closePanel();
    return;
  }
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  if ((decide.isOpen() ? decide : !panel() && VIEWS[route.view])?.key?.(event)) event.preventDefault();
});

/* ---------------------------------------------------------------- hints and theme */

let tipOwner;
function showTip(element) {
  tipOwner = element;
  tipEl.textContent = element.getAttribute('data-tip');
  tipEl.hidden = false;
  const r = element.getBoundingClientRect();
  const width = tipEl.offsetWidth;
  const height = tipEl.offsetHeight;
  tipEl.style.left = `${Math.max(6, Math.min(window.innerWidth - width - 6, r.left + r.width / 2 - width / 2))}px`;
  tipEl.style.top = `${r.top - height - 8 > 4 ? r.top - height - 8 : Math.min(window.innerHeight - height - 6, r.bottom + 8)}px`;
}
function hideTip() {
  tipOwner = undefined;
  tipEl.hidden = true;
}
document.addEventListener('pointerover', (event) => {
  const element = event.target.closest('[data-tip]');
  if (element) showTip(element);
  else hideTip();
});
document.addEventListener('focusin', (event) => {
  const element = event.target.closest('[data-tip]');
  if (element && event.target.matches(':focus-visible')) showTip(element);
  else hideTip();
});
document.addEventListener('scroll', hideTip, true);

const dark = window.matchMedia('(prefers-color-scheme: dark)');
function switchTheme() {
  const root = document.documentElement;
  const next = (root.dataset.theme || (dark.matches ? 'dark' : 'light')) === 'dark' ? 'light' : 'dark';
  root.dataset.theme = next;
  try { localStorage.setItem('theme', next); } catch { /* not remembered, still switched */ }
}

/* ---------------------------------------------------------------- start */

let resizing;
const redraw = () => { window.cancelAnimationFrame(resizing); resizing = window.requestAnimationFrame(render); };
const sizes = new window.ResizeObserver(redraw);
for (const name of ['#map', '#project-view', '#time-view', '#improve-view', '#more-view']) sizes.observe($(name));
document.addEventListener('scroll', hintBelow, true);
window.addEventListener('resize', () => { station.close(); pause.close(); redraw(); });
// A notice comes and goes without a drawing of its own, and takes room from the page.
// What moves a button under the pointer disarms it, as if it had just appeared.
new window.ResizeObserver(() => { if (panel()) rearm(); redraw(); }).observe($('#shelf'));
// Ages and elapsed times move on their own.
window.setInterval(() => { if (!document.hidden) render(); }, 5000);
document.addEventListener('visibilitychange', () => { if (!document.hidden && connected) void poll(); });
document.fonts?.ready.then(render);
// A new bootstrap link pasted into a tab already on this page changes only the hash, which does not reload it.
window.addEventListener('hashchange', () => { if (/(?:^|#)bootstrap=/.test(window.location.hash)) void begin(); else { readAddress(); render(); } });
window.addEventListener('popstate', () => { if (!/(?:^|#)bootstrap=/.test(window.location.hash)) { readAddress(); render(); } });
if (!/(?:^|#)bootstrap=/.test(window.location.hash)) readAddress();
void begin();
