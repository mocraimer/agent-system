/* global window, document, localStorage */
/* Start, session, polling, the views and the panels; focus and scroll survive every update. */
import { api, connect } from './api.js';
import { age, clock, h, patch } from './draw.js';
import { BAND_HOURS, drawBand } from './band.js';
import * as decide from './decide.js';
import { drawGauges } from './gauges.js';
import { drawKey } from './key.js';
import { drawMap, geometry, oldestWaiting } from './map.js';
import { createMore } from './more.js';
import * as run from './run.js';
import * as station from './station.js';
import { drawStrips } from './strips.js';

const $ = (selector) => document.querySelector(selector);
const mapEl = $('#map');
const railEl = $('#rail');
const bandEl = $('#band');
const panelEl = $('#panel');
const popEl = $('#pop');
const keyEl = $('#key');
const tipEl = $('#tip');
const narrow = window.matchMedia('(max-width: 700px)');

let picture;
let history;
let skew = 0;
let failures = 0;
let connected = false;
let view = 'map';
/** More was asked for before there was a picture to show it from. */
let moreDue = false;
let keyOpen = false;
let returnTo;
let more;

const now = () => Date.now() + skew;
const context = {
  picture: () => picture,
  now,
  render,
  poll,
  say: (words) => { $('#say').textContent = words; },
  openRecord(project, ref) { closePanel(); setView('more'); more.inspect(project, ref); },
};
for (const panel of [decide, run, station]) panel.start(context);
const panel = () => (decide.isOpen() ? decide : run.isOpen() ? run : undefined);

/* ---------------------------------------------------------------- drawing */

function header() {
  const button = $('#waiting');
  const projects = picture?.projects || [];
  button.hidden = !projects.length;
  if (button.hidden) return;
  const count = projects.reduce((n, p) => n + p.waiting.count, 0);
  const unread = projects.every((p) => p.store.state === 'none');
  const oldest = oldestWaiting(projects);
  const waited = oldest ? age(now() - Date.parse(oldest.at)) : undefined;
  button.disabled = unread || count === 0;
  button.classList.toggle('none', button.disabled);
  patch(button, unread ? h('span', { 'data-key': 'unread' }, 'Store not read yet')
    : count === 0 ? h('span', { 'data-key': 'nothing' }, 'Nothing waits for you')
      : [h('b', { 'data-key': 'count' }, count), h('span', { 'data-key': 'words', class: 'waiting-words' }, count === 1 ? 'waits for you' : 'wait for you'),
        waited ? h('span', { 'data-key': 'oldest', class: 'waiting-oldest' }, `oldest ${waited}`) : null]);
  document.title = count ? `(${count}) Agent system control` : 'Agent system control';
}

function banner() {
  const el = $('#offline');
  el.hidden = failures < 3;
  if (!el.hidden) el.textContent = `Console not answering${picture ? `. Showing what was read at ${clock(picture.at)}` : ''}.`;
}

function drawHome() {
  if (!picture) return;
  const { projects, windows } = picture;
  const time = now();
  const small = narrow.matches;
  document.body.classList.toggle('narrow', small);
  patch(railEl, drawGauges(windows, time, { horizontal: small }));
  railEl.hidden = !windows.length;
  bandEl.hidden = !projects.length;
  bandEl.classList.toggle('many', projects.length > 3);
  const width = mapEl.clientWidth;
  const height = mapEl.clientHeight;
  // A hidden or collapsing window has nothing to lay out.
  if (width < 200) return;
  if (small) patch(mapEl, projects.length ? drawStrips({ width, projects, now: time }) : drawMap({ width, height, projects, now: time }));
  else patch(mapEl, drawMap({ width, height, projects, now: time, selected: decide.selected() }));
  if (projects.length) {
    patch(bandEl, drawBand({ history, projects, now: time, width: bandEl.clientWidth, left: small ? 40 : geometry(width).LW }));
  }
}

let drawing = false;
function render() {
  if (drawing || !connected) return;
  drawing = true;
  header();
  banner();
  if (view === 'map') drawHome();
  const current = panel();
  panelEl.hidden = !current;
  document.body.classList.toggle('with-panel', Boolean(current));
  patch(panelEl, current ? current.draw() : []);
  current?.afterDraw(panelEl);
  const pop = station.isOpen() ? station.draw() : null;
  popEl.hidden = !pop;
  patch(popEl, pop);
  if (pop) station.afterDraw(popEl);
  if (tipOwner && !tipOwner.isConnected) hideTip();
  drawing = false;
}

/* ---------------------------------------------------------------- polling */

let timer;
let polling;
let historyRead = 0;
let historyRevision;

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
      const answer = await api(`/api/live${picture ? `?since=${encodeURIComponent(picture.revision)}` : ''}`);
      skew = Date.parse(answer.at) - Date.now();
      failures = 0;
      if (!answer.unchanged) {
        picture = answer;
        decide.changed();
      } else picture = { ...picture, at: answer.at };
      void readHistory();
      run.polled();
    } catch (error) {
      if (error.status === 401) return disconnected(error);
      failures++;
    }
    polling = undefined;
    render();
    const wait = failures ? Math.min(30_000, 1000 * 2 ** failures) : document.hidden ? 15_000 : 2000;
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
  $('#waiting').hidden = true;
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
  $('#connect').hidden = true;
  $('#main').hidden = false;
  more ||= createMore($('#more-view'), () => picture?.projects || []);
  // A new session re-reads a More that is already open.
  moreDue ||= Boolean(picture);
  await poll();
  if (view === 'more' && moreDue) more.show();
  moreDue = false;
}

/* ---------------------------------------------------------------- views and panels */

function setView(next) {
  view = next;
  for (const button of document.querySelectorAll('[data-view]')) {
    if (button.dataset.view === view) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  $('#map-view').hidden = view !== 'map';
  $('#more-view').hidden = view !== 'more';
  if (view !== 'map') { closeEverything(); render(); }
  else render();
}

const focusKey = (key, root = document) => key && root.querySelector(`[data-key="${window.CSS.escape(key)}"]`)?.focus();

function closeKey() {
  if (!keyOpen) return;
  keyOpen = false;
  keyEl.hidden = true;
  $('#key-button').setAttribute('aria-expanded', 'false');
}

function closePanel() {
  if (!panel()) return;
  decide.close();
  run.close();
  render();
  focusKey(returnTo);
  // The opener may be gone with the last item of its pile.
  if (document.activeElement === document.body) $('#waiting').focus();
}

function closeEverything() {
  closeKey();
  station.close();
  decide.close();
  run.close();
}

/** Open a panel over the map, remembering where the keyboard was. */
function openPanel(element, open) {
  if (!panel()) returnTo = element.dataset.key || station.opener();
  station.close();
  closeKey();
  hideTip();
  decide.close();
  run.close();
  open();
  render();
}

function openPile(element) {
  const { project, stage, at = 'pile', ref } = element.dataset;
  openPanel(element, () => decide.show({ project, stage, at, ref }));
}

function openOldest(element) {
  const oldest = oldestWaiting(picture.projects) || { project: picture.projects.find((p) => p.waiting.count) };
  const { project, ref } = oldest;
  if (!project) return;
  if (view !== 'map') setView('map');
  const holds = (pile) => pile && (!ref || pile.refs.includes(ref));
  let target;
  for (const st of project.stations) {
    if (holds(st.pile)) target ||= { stage: st.stage, at: 'pile' };
    else if (holds(st.held)) target ||= { stage: st.stage, at: 'held' };
  }
  if (holds(project.faults)) target ||= { at: 'faults' };
  if (target) openPanel(element, () => decide.show({ project: project.id, ref, ...target }));
}

document.addEventListener('click', (event) => {
  const element = event.target.closest('[data-act], [data-do], [data-view]');
  if (!element) {
    if (station.isOpen() && !popEl.contains(event.target)) { station.close(); render(); }
    if (keyOpen && !keyEl.firstChild.contains(event.target)) closeKey();
    return;
  }
  if (element.closest('#more-view')) return;
  const { act, do: doing, view: to } = element.dataset;
  if (to) {
    setView(to);
    // Before the first picture there is no telling which projects exist; the start shows it then.
    if (to === 'more' && picture) more.show();
    else if (to === 'more') moreDue = true;
    return;
  }
  if (doing) return void (popEl.contains(element) ? station.click(element) : panel()?.click(element));
  if (act === 'pile') openPile(element);
  else if (act === 'oldest') openOldest(element);
  else if (act === 'run') openPanel(element, () => run.show({ project: element.dataset.project, run: element.dataset.run }));
  else if (act === 'station') {
    closeKey();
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

document.addEventListener('input', (event) => { if (panelEl.contains(event.target)) panel()?.input?.(event.target); });

document.addEventListener('keydown', (event) => {
  // A held Enter must not act twice, on this item or the next.
  if (event.key === 'Enter' && event.repeat) return event.preventDefault();
  if (event.key === 'Escape') {
    hideTip();
    if (keyOpen) { closeKey(); focusKey('key-button'); }
    else if (station.isOpen()) {
      const back = station.opener();
      station.close();
      render();
      focusKey(back);
    } else closePanel();
    return;
  }
  if (event.ctrlKey || event.metaKey || event.altKey || !decide.isOpen()) return;
  if (decide.key(event)) event.preventDefault();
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
new window.ResizeObserver(redraw).observe(mapEl);
window.addEventListener('resize', () => { station.close(); redraw(); });
// Ages and elapsed times move on their own.
window.setInterval(() => { if (!document.hidden) render(); }, 5000);
document.addEventListener('visibilitychange', () => { if (!document.hidden && connected) void poll(); });
document.fonts?.ready.then(render);
// A new bootstrap link pasted into a tab already on this page changes only the hash, which does not reload it.
window.addEventListener('hashchange', () => { if (/(?:^|#)bootstrap=/.test(window.location.hash)) void begin(); });
void begin();
