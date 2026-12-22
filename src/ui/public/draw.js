/* global document */
/* Elements, in-place updates, and the words for times and sizes. Text goes in as text, never as markup. */

const SVG = 'http://www.w3.org/2000/svg';
const UNITLESS = new Set(['opacity', 'z-index', 'flex', 'flex-grow', 'font-weight', 'line-height', '-webkit-line-clamp', 'order']);

function build(node, attrs, children) {
  for (const [name, value] of Object.entries(attrs || {})) {
    if (value === undefined || value === null || value === false) continue;
    // Styles go through the CSSOM: the page's policy refuses style attributes.
    if (name === 'style') {
      for (const [property, v] of Object.entries(value)) {
        node.style.setProperty(property, typeof v === 'number' && !property.startsWith('--') && !UNITLESS.has(property) ? `${v}px` : String(v));
      }
    } else if (name === 'value') node.value = value;
    else if (name !== 'dir') node.setAttribute(name, value === true ? '' : String(value));
  }
  for (const child of children.flat(9)) {
    if (child === null || child === undefined || child === false || child === '') continue;
    node.append(typeof child === 'object' ? child : document.createTextNode(String(child)));
  }
  // Last: with `dir="auto"` set first, the browser reads all the content again at each append.
  if (attrs?.dir) node.setAttribute('dir', attrs.dir);
  return node;
}

export const h = (tag, attrs, ...children) => build(document.createElement(tag), attrs, children);
export const s = (tag, attrs, ...children) => build(document.createElementNS(SVG, tag), attrs, children);

const keyOf = (node) => (node.nodeType === 1 ? node.getAttribute('data-key') : null);
const sameKind = (a, b) => a.nodeType === b.nodeType && (a.nodeType !== 1 || (a.tagName === b.tagName && a.namespaceURI === b.namespaceURI));

/**
 * Make `parent`'s children look like `next`, touching only what differs, so an
 * update keeps focus, scroll, typed text and running animations. Siblings that
 * can come and go carry `data-key`.
 */
export function patch(parent, ...next) {
  const wanted = next.flat(9).filter((n) => n !== null && n !== undefined && n !== false && n !== '')
    .map((n) => (typeof n === 'object' ? n : document.createTextNode(String(n))));
  const keys = new Set(wanted.map(keyOf).filter(Boolean));
  for (const child of [...parent.childNodes]) {
    const key = keyOf(child);
    if (key && !keys.has(key)) child.remove();
  }
  const keyed = new Map();
  for (const child of parent.childNodes) if (keyOf(child)) keyed.set(keyOf(child), child);
  let cursor = parent.firstChild;
  for (const node of wanted) {
    const key = keyOf(node);
    const target = key ? keyed.get(key) : cursor && !keyOf(cursor) ? cursor : null;
    if (target && sameKind(target, node)) {
      if (target === cursor) cursor = cursor.nextSibling;
      // Moving a node drops its focus, so the one that holds it stays and what stands before it goes behind.
      else if (target.contains(document.activeElement)) {
        const behind = target.nextSibling;
        while (cursor && cursor !== target) {
          const passed = cursor;
          cursor = cursor.nextSibling;
          parent.insertBefore(passed, behind);
        }
        cursor = target.nextSibling;
      } else parent.insertBefore(target, cursor);
      sync(target, node);
    } else parent.insertBefore(node, cursor);
  }
  while (cursor) {
    const after = cursor.nextSibling;
    cursor.remove();
    cursor = after;
  }
}

function sync(old, next) {
  if (old.nodeType !== 1) {
    if (old.data !== next.data) old.data = next.data;
    return;
  }
  // `open` is the reader's own doing; a redraw leaves it.
  for (const name of old.getAttributeNames()) if (!next.hasAttribute(name) && name !== 'open') old.removeAttribute(name);
  for (const name of next.getAttributeNames()) {
    if (name === 'style') syncStyle(old.style, next.style);
    else if (old.getAttribute(name) !== next.getAttribute(name)) old.setAttribute(name, next.getAttribute(name));
  }
  // What someone typed or picked stays; an element marked data-keep owns its own content.
  if (old.tagName === 'TEXTAREA' || old.hasAttribute('data-keep')) return;
  patch(old, ...next.childNodes);
}

function syncStyle(old, next) {
  for (let i = old.length - 1; i >= 0; i--) if (!next.getPropertyValue(old[i])) old.removeProperty(old[i]);
  for (let i = 0; i < next.length; i++) {
    const value = next.getPropertyValue(next[i]);
    if (old.getPropertyValue(next[i]) !== value) old.setProperty(next[i], value);
  }
}

/* ---------------------------------------------------------------- words */

/** A node built once, such as a form: redraws leave it where it is, with its focus and what was typed. */
export const keep = (key, node) => h('div', { 'data-keep': true, 'data-key': key }, node.isConnected ? null : node);

export const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;

/** How long something has waited, in one unit: `8m`, `5h`, `3d`. */
export function age(ms) {
  const minutes = Math.max(0, Math.floor(ms / MINUTE));
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 48 * 60) return `${Math.floor(minutes / 60)}h`;
  return `${Math.floor(minutes / 1440)}d`;
}

/** How long something took or has been going: `14m`, `1h 05m`. */
export function span(ms) {
  if (ms < MINUTE) return `${Math.max(0, Math.round(ms / 1000))}s`;
  const minutes = Math.floor(ms / MINUTE);
  if (minutes < 60) return `${minutes}m`;
  if (minutes >= 48 * 60) return `${Math.floor(minutes / 1440)}d`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
}

const two = (n) => String(n).padStart(2, '0');
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const clock = (t) => { const d = new Date(t); return `${two(d.getHours())}:${two(d.getMinutes())}`; };
/** A time of day, with the weekday when it is more than twenty hours off, and the date when more than six days. */
export const clockDay = (t, now) => {
  const off = Math.abs(Date.parse(t) - now);
  const day = new Date(t);
  return `${off > 144 * HOUR ? `${day.getDate()} ${MONTHS[day.getMonth()]} ` : off > 20 * HOUR ? `${DAYS[day.getDay()]} ` : ''}${clock(t)}`;
};
export const since = (iso, now) => (iso ? age(now - Date.parse(iso)) : undefined);
export const initial = (name) => ([...String(name)][0] || '?').toUpperCase();
