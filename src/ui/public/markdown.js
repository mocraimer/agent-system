/*
 * A small Markdown reader for store text. It builds elements and text nodes only:
 * whatever a comment holds, no markup of its own reaches the page.
 */
/* global URL */
import { h } from './draw.js';

// Every span is bounded and no two repeats can share the same characters, so a comment full of unclosed marks cannot stall the page.
const INLINE = /(?<!`)(`+)(?!`)([\s\S]{0,1000}?[^`])\1(?!`)|\[([^[\]\n]{0,300})\]\(\s{0,8}<?((?:[^()\s>]|\([^()\s>]{0,200}\)){1,2000})>?(?:\s{1,8}"[^"\n]{0,200}")?\s{0,8}\)|<(https?:\/\/[^>\s]{1,2000})>|(https?:\/\/[^\s<>()]{0,2000}[^\s<>().,;:!?'"])|\*\*(?=\S)([\s\S]{0,600}?\S)\*\*|(?<![\w*])\*(?=[^\s*])([^*\n]{0,600}?[^\s*])\*(?![\w*])|(?<![\w_])_(?=[^\s_])([^_\n]{0,600}?[^\s_])_(?![\w_])/g;
/** Quotes and lists deeper than this read as plain text. */
const DEEPEST = 6;

/** A link's words can say anything: where it goes is said beside it unless they name it. */
function link(url, children) {
  if (!/^https?:\/\//i.test(url)) return h('span', null, children, ` (${url})`);
  const anchor = h('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, children);
  let host;
  try { host = new URL(url).host; } catch { return anchor; }
  const named = anchor.textContent.toLowerCase().split(/[^a-z0-9.:-]+/).some((word) => word.replace(/[.:]+$/, '') === host);
  return named ? anchor : [anchor, h('span', { class: 'link-host', dir: 'ltr' }, ` (${host})`)];
}

/** Plain text of a paragraph: each of its line ends is a break. */
const broken = (text) => text.split('\n').flatMap((part, i) => (i ? [h('br'), part] : [part]));

function inline(text) {
  const out = [];
  let from = 0;
  for (const m of text.matchAll(INLINE)) {
    if (m.index > from) out.push(...broken(text.slice(from, m.index)));
    // A code span may run over the end of a line, which in it is a space.
    if (m[2] !== undefined) out.push(h('code', null, m[2].replace(/\n/g, ' ').replace(/^ (.*) $/, '$1')));
    else if (m[4] !== undefined) out.push(link(m[4], inline(m[3] || m[4])));
    else if (m[5] || m[6]) out.push(link(m[5] || m[6], m[5] || m[6]));
    else if (m[7] !== undefined) out.push(h('strong', null, inline(m[7])));
    else out.push(h('em', null, inline(m[8] ?? m[9])));
    from = m.index + m[0].length;
  }
  if (from < text.length) out.push(...broken(text.slice(from)));
  return out;
}

const lines = (rows) => inline(rows.join('\n'));
/** Four spaces or a tab: outside a paragraph and a list, the start of a line of code. */
const INDENTED = /^(?: {4}| {0,3}\t)/;
const FENCE = /^\s*(```+|~~~+)\s*([\w+-]*)/;
const HEADING = /^\s{0,3}(#{1,6})\s(.*)$/;
const ITEM = /^(\s*)([-*+]|\d{1,3}[.)])\s+(.*)$/;
const RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const QUOTE = /^\s{0,3}>\s?/;
const TABLE_RULE = /^\s*(?:\|\s*)?:?--.*\|/;
const cells = (row) => row.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));

/** A heading without the `#`s some writers close it with. */
function unclosed(title) {
  let end = title.length;
  while (title[end - 1] === '#') end--;
  return end === 0 || (end < title.length && /\s/.test(title[end - 1])) ? title.slice(0, end).trimEnd() : title;
}

function list(rows, start, depth) {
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
    } else if (m && depth < DEEPEST) {
      const nested = list(rows, i, depth + 1);
      items.at(-1).below.push(nested.node);
      i = nested.end;
    } else if (rows[i].trim() && (m || /^\s/.test(rows[i]))) {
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

function blocks(rows, depth = 0) {
  const out = [];
  let i = 0;
  // Indented lines after a list are more of its last item, not code.
  let listed = false;
  while (i < rows.length) {
    const row = rows[i];
    const fence = FENCE.exec(row);
    const heading = HEADING.exec(row);
    if (row.trim() && !/^\s/.test(row)) listed = ITEM.test(row);
    if (!row.trim()) i++;
    else if (!listed && INDENTED.test(row)) {
      const code = [];
      for (; i < rows.length && (INDENTED.test(rows[i]) || !rows[i].trim()); i++) code.push(rows[i].replace(INDENTED, ''));
      while (!code.at(-1).trim()) code.pop();
      out.push(h('pre', { dir: 'ltr', tabindex: 0 }, h('code', null, code.join('\n'))));
    } else if (fence) {
      const code = [];
      for (i++; i < rows.length && !rows[i].trim().startsWith(fence[1]); i++) code.push(rows[i]);
      i++;
      out.push(h('pre', { dir: 'ltr', tabindex: 0 }, h('code', null, code.join('\n'))));
    } else if (heading) {
      out.push(h(heading[1].length <= 2 ? 'h3' : 'h4', { dir: 'auto' }, inline(unclosed(heading[2].trim()))));
      i++;
    } else if (RULE.test(row)) {
      out.push(h('hr'));
      i++;
    } else if (QUOTE.test(row) && depth < DEEPEST) {
      const quoted = [];
      for (; i < rows.length && QUOTE.test(rows[i]); i++) quoted.push(rows[i].replace(QUOTE, ''));
      out.push(h('blockquote', { dir: 'auto' }, blocks(quoted, depth + 1)));
    } else if (ITEM.test(row)) {
      listed = true;
      const read = list(rows, i, depth);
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
      while (i < rows.length && rows[i].trim() && ![FENCE, HEADING, ITEM, ...(depth < DEEPEST ? [QUOTE] : []), RULE].some((re) => re.test(rows[i])));
      out.push(h('p', { dir: 'auto' }, lines(text)));
    }
  }
  return out;
}

/** A fence's opening line, quoted or listed too; a run of backticks; a comment's opening; a folding tag. */
const MARKS = /^(?:[ \t]*>)*[ \t]*(`{3,}|~{3,})|`+|<!--|<\/?(?:details|summary)(?![\w-])[^<>]{0,200}>/gim;

/** Past the line that closes the fence, or to the end. */
function pastFence(text, from, fence) {
  const close = new RegExp(`^(?:[ \\t]*>)*[ \\t]*${fence}`, 'gm');
  close.lastIndex = from;
  return close.test(text) ? close.lastIndex : text.length;
}

/** A line that goes on no code span: blank, or the start of another block, a comment too. */
const ENDS = String.raw` {0,3}(?:> {0,4})*<!--|[ \t]*(?:>[ \t]*)*(?:\n|$|#{1,6}[ \t]|${'```'}|~~~|(?:[-*+]|\d{1,3}[.)])[ \t]|(?:[-*_][ \t]*){3,}(?:\n|$))`;
const RUNS_PLAIN = new RegExp(String.raw`${'`'}+|\n(?=${ENDS}|[ \t]{0,3}>)`, 'g');
const RUNS_QUOTED = new RegExp(String.raw`${'`'}+|\n(?=${ENDS})`, 'g');

/**
 * Past the code span these backticks open, or past them alone when nothing closes it.
 * A span runs on over the lines of its paragraph; a heading and a table row are one line.
 */
function pastSpan(text, at, ticks, line) {
  const opening = text.slice(line, line + 40);
  const quoted = /^[ \t]{0,3}>/.test(opening);
  const runs = /^[ \t]*(?:>[ \t]*)*(?:#{1,6}[ \t]|\|)/.test(opening) ? /`+|\n/g : new RegExp(quoted ? RUNS_QUOTED : RUNS_PLAIN);
  runs.lastIndex = at + ticks;
  for (let run = runs.exec(text); run && run[0] !== '\n'; run = runs.exec(text)) if (run[0].length === ticks) return runs.lastIndex;
  return at + ticks;
}

/** How far in a line begins, a tab going to the next fourth column. */
function indent(line) {
  let at = 0;
  for (const space of /^[ \t]*/.exec(line)[0]) at += space === '\t' ? 4 - (at % 4) : 1;
  return at;
}

/** Where the lines of indented code begin and end: what stands in them is words, a comment too. */
function indentedCode(text) {
  const found = [];
  let at = 0;
  // Whether a paragraph is open, which an indented line only goes on; where the words of the list item begin, which code in it is further in than.
  let open = false;
  let item = 0;
  let quotes = 0;
  let fence;
  for (const line of text.split('\n')) {
    const marks = /^(?:[ \t]{0,3}> ?)*/.exec(line)[0];
    const body = line.slice(marks.length);
    const depth = marks.split('>').length - 1;
    if (depth > quotes) open = false;
    quotes = depth;
    const fenced = /^[ \t]*(```|~~~)/.exec(body);
    if (fence) {
      if (fenced?.[1] === fence) fence = undefined;
      open = false;
    } else if (!body.trim()) open = false;
    else if (!open && indent(body) >= item + 4) found.push({ from: at, to: at + line.length });
    else {
      const [, , mark, words] = ITEM.exec(body) ?? [];
      const own = Boolean(fenced) || HEADING.test(body) || RULE.test(body) || (body.trimStart().startsWith('<!--') && body.trimEnd().endsWith('-->'));
      // A line further out than the item's words is not in the item, unless it goes on its paragraph.
      if (own || !open) item = Math.min(item, indent(body));
      if (fenced) fence = fenced[1];
      if (mark && !own) item = indent(body) + body.trimStart().length - words.length;
      open = !own;
    }
    at += line.length + 1;
  }
  return found;
}

/** Markers are comments for the loop and folding tags carry no words of their own. In code both are words like any other, and stay. */
function uncomment(text) {
  const out = [];
  const marks = new RegExp(MARKS);
  const code = indentedCode(text);
  let block = 0;
  // Where the line of the mark begins. Marks only move on, so each line end is looked for once.
  let line = 0;
  let end = text.indexOf('\n');
  let kept = 0;
  // One comment that never closes means no later one does.
  let open = false;
  for (let m = marks.exec(text); m; m = marks.exec(text)) {
    while (end >= 0 && end < m.index) {
      line = end + 1;
      end = text.indexOf('\n', line);
    }
    while (block < code.length && code[block].to <= m.index) block++;
    if (block < code.length && code[block].from <= m.index) marks.lastIndex = code[block].to;
    else if (m[1]) marks.lastIndex = pastFence(text, marks.lastIndex, m[1]);
    else if (m[0][0] === '`') marks.lastIndex = pastSpan(text, m.index, m[0].length, line);
    else if (m[0] !== '<!--') {
      out.push(text.slice(kept, m.index), '\n');
      kept = marks.lastIndex;
    } else if (!open) {
      const close = text.indexOf('-->', marks.lastIndex);
      if (close < 0) open = true;
      else {
        out.push(text.slice(kept, m.index));
        kept = marks.lastIndex = close + 3;
      }
    }
  }
  out.push(text.slice(kept));
  return out.join('');
}

export function markdown(source) {
  const text = uncomment(String(source || '').replace(/\r\n?|[\u2028\u2029]/g, '\n'));
  return blocks(text.split('\n'));
}
