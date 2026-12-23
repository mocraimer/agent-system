/* A run's files, listed and opened in place. */
import { apiText } from './api.js';
import { h } from './draw.js';

export const evidenceUrl = (run, name) => `/api/evidence/runs/${encodeURIComponent(run)}/${encodeURIComponent(name)}`;

/** `files` are `{ name, url, bytes? }`; `texts` holds those opened. A press is `data-do="file"`. */
export const fileList = (files, texts) => h('ul', { class: 'files' }, files.map(({ name, url, bytes }) => h('li', { 'data-key': name },
  h('button', { class: 'link', type: 'button', 'data-do': 'file', 'data-name': name, 'data-url': url, 'aria-expanded': texts.has(name) ? 'true' : 'false' },
    bytes === undefined ? name : `${name} · ${bytes} bytes`),
  texts.has(name) ? h('pre', { class: 'output', tabindex: 0 }, texts.get(name)) : null)));

export async function toggleFile(texts, { name, url }) {
  if (texts.has(name)) texts.delete(name);
  else texts.set(name, await apiText(url).catch((error) => error.message));
}
