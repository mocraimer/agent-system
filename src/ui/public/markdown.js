/*
 * A small Markdown reader for store text. It builds elements and text nodes only:
 * whatever a comment holds, no markup of its own reaches the page.
 */
import { h } from './draw.js';

const INLINE = /(`+)([\s\S]*?[^`])\1(?!`)|\[([^\]\n]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)|<(https?:\/\/[^>\s]+)>|(https?:\/\/[^\s<>()]*[^\s<>().,;:!?'"])|\*\*(?=\S)([\s\S]*?\S)\*\*|(?<![\w*])\*(?=[^\s*])([^*\n]*?[^\s*])\*(?![\w*])|(?<![\w_])_(?=[^\s_])([^_\n]*?[^\s_])_(?![\w_])/g;

const link = (url, children) => (/^https?:\/\//i.test(url)
  ? h('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, children)
  : h('span', null, children, ` (${url})`));

function inline(text) {
  const out = [];
  let from = 0;
  for (const m of text.matchAll(INLINE)) {
    if (m.index > from) out.push(text.slice(from, m.index));
    if (m[2] !== undefined) out.push(h('code', null, m[2].replace(/^ (.*) $/, '$1')));
    else if (m[4] !== undefined) out.push(link(m[4], inline(m[3] || m[4])));
    else if (m[5] || m[6]) out.push(link(m[5] || m[6], m[5] || m[6]));
    else if (m[7] !== undefined) out.push(h('strong', null, inline(m[7])));
    else out.push(h('em', null, inline(m[8] ?? m[9])));
    from = m.index + m[0].length;
  }
  if (from < text.length) out.push(text.slice(from));
  return out;
}

const lines = (rows) => rows.flatMap((row, i) => (i ? [h('br'), ...inline(row)] : inline(row)));
const FENCE = /^\s*(```+|~~~+)\s*([\w+-]*)/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const ITEM = /^(\s*)([-*+]|\d{1,3}[.)])\s+(.*)$/;
const RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const QUOTE = /^\s{0,3}>\s?/;
const TABLE_RULE = /^\s*\|?\s*:?-{2,}.*\|/;
const cells = (row) => row.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));

function list(rows, start) {
  const indent = ITEM.exec(rows[start])[1].length;
  const ordered = /\d/.test(ITEM.exec(rows[start])[2]);
  const items = [];
  let i = start;
  while (i < rows.length) {
    const m = ITEM.exec(rows[i]);
    if (m && m[1].length < indent) break;
    if (m && m[1].length === indent) {
      if (/\d/.test(m[2]) !== ordered) break;
      const box = /^\[([ xX])\]\s+(.*)$/.exec(m[3]);
      items.push({ text: [box ? `${box[1] === ' ' ? '☐' : '☑'} ${box[2]}` : m[3]], below: [] });
      i++;
    } else if (m) {
      const nested = list(rows, i);
      items.at(-1).below.push(nested.node);
      i = nested.end;
    } else if (rows[i].trim() && /^\s/.test(rows[i])) {
      items.at(-1).text.push(rows[i].trim());
      i++;
    } else if (!rows[i].trim() && (ITEM.exec(rows[i + 1] || '')?.[1].length ?? -1) >= indent) i++;
    else break;
  }
  const first = Number.parseInt(ITEM.exec(rows[start])[2], 10);
  return {
    node: h(ordered ? 'ol' : 'ul', { dir: 'auto', start: ordered && first > 1 ? first : undefined }, items.map((it) => h('li', { dir: 'auto' }, lines(it.text), it.below))),
    end: i,
  };
}

function blocks(rows) {
  const out = [];
  let i = 0;
  while (i < rows.length) {
    const row = rows[i];
    const fence = FENCE.exec(row);
    const heading = HEADING.exec(row);
    if (!row.trim()) i++;
    else if (fence) {
      const code = [];
      for (i++; i < rows.length && !rows[i].trim().startsWith(fence[1]); i++) code.push(rows[i]);
      i++;
      out.push(h('pre', { dir: 'ltr', tabindex: 0 }, h('code', null, code.join('\n'))));
    } else if (heading) {
      out.push(h(heading[1].length <= 2 ? 'h3' : 'h4', { dir: 'auto' }, inline(heading[2])));
      i++;
    } else if (RULE.test(row)) {
      out.push(h('hr'));
      i++;
    } else if (QUOTE.test(row)) {
      const quoted = [];
      for (; i < rows.length && QUOTE.test(rows[i]); i++) quoted.push(rows[i].replace(QUOTE, ''));
      out.push(h('blockquote', { dir: 'auto' }, blocks(quoted)));
    } else if (ITEM.test(row)) {
      const read = list(rows, i);
      out.push(read.node);
      i = read.end;
    } else if (row.includes('|') && TABLE_RULE.test(rows[i + 1] || '')) {
      const head = cells(row);
      const body = [];
      for (i += 2; i < rows.length && rows[i].includes('|'); i++) body.push(cells(rows[i]));
      out.push(h('div', { class: 'table-scroll', tabindex: 0 }, h('table', null,
        h('thead', null, h('tr', null, head.map((c) => h('th', { dir: 'auto' }, inline(c))))),
        h('tbody', null, body.map((r) => h('tr', null, r.map((c) => h('td', { dir: 'auto' }, inline(c)))))))));
    } else {
      const text = [];
      do text.push(rows[i++].trim());
      while (i < rows.length && rows[i].trim() && ![FENCE, HEADING, ITEM, QUOTE, RULE].some((re) => re.test(rows[i])));
      out.push(h('p', { dir: 'auto' }, lines(text)));
    }
  }
  return out;
}

export function markdown(source) {
  // Markers are comments for the loop; folding tags carry no words of their own.
  const text = String(source || '').replace(/<!--[\s\S]*?-->/g, '').replace(/<\/?(details|summary)[^>]*>/gi, '\n').replace(/\r\n?/g, '\n');
  return blocks(text.split('\n'));
}
