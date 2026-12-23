import { createHash } from 'node:crypto';

/**
 * The hidden markers the loop reads and writes on GitHub.
 *
 * A marker is how the loop recognises its own writing among the operator's: the loop
 * posts under the operator's account, so authorship alone cannot tell the two apart.
 * Each one is an HTML comment, invisible on GitHub, parsed with a strict pattern so
 * prose that merely mentions a marker does not read as one.
 *
 * Two things decide whether a marker counts. Anyone who can comment can type one, so
 * every reader here takes `LoopText`: text the account the loop posts as wrote, which
 * only `loopTexts` and `loopText` produce. And that account repeats what others wrote,
 * in a review summary or an operator's quoted reply, so a marker counts only where
 * `loopComment` puts it: the opening lines of a comment, or the lines right above the
 * loop's signature that ends it. Everything between is made harmless when it is posted and
 * passed over when it is read.
 *
 * Every marker starts `<!-- <prefix>-`, where the prefix is the target repository's
 * "marker prefix" (store-config, "Coordinator protocol"). A process works one
 * repository, so the prefix is set once per process with `useMarkerPrefix` when the
 * policy is read; the exported markers below are live bindings that follow it.
 */

let prefix = 'agentsys';

/** The phrase every comment the loop posts on a pull request is signed with. */
export const LOOP_SIGNATURE = "dispatched by the coordinator's loop";

/* ------------------------------------------------------------------ authorship */

declare const NAMED_BY_GITHUB: unique symbol;
/** The login the loop posts as. A login from anywhere else, such as a comment's author, is not one. */
export type LoopAccount = string & { readonly [NAMED_BY_GITHUB]: true };

/** The login GitHub gave for the session `gh` runs as. Called where that answer is read, and nowhere else. */
export function loopAccountNamed(login: string): LoopAccount {
  return login as LoopAccount;
}

const CHECKED: unique symbol = Symbol('whose text this was checked to be');

/**
 * GitHub text the account the loop posts as wrote, carrying the account it was checked
 * against. Only `loopTexts` and `loopText` make one, so a reader that takes it cannot be
 * handed another account's text.
 */
export type LoopText<T extends { body: string } = { body: string }> = T & { readonly [CHECKED]: { readonly account: LoopAccount; readonly body: string } };

/** A comment or issue, who wrote it, and who last changed it. */
export interface Authored {
  body: string;
  /** Absent where the store did not say, which no reader trusts. */
  author?: string;
  /** Who last edited it: absent when nobody has, empty when GitHub does not name them. */
  editedBy?: string;
}

const sameLogin = (a: string | undefined, b: string | undefined): boolean => Boolean(a) && a!.toLowerCase() === b?.toLowerCase();

/** True when `login` wrote the text as it now stands. An edit by anyone else makes it theirs, though GitHub still names the first author. */
export function wroteIt(item: Omit<Authored, 'body'>, login: string | undefined): boolean {
  return sameLogin(item.author, login) && (item.editedBy === undefined || sameLogin(item.editedBy, login));
}

/** One item as trusted text, or undefined when another account wrote or last edited it. With no account resolved, nothing is trusted. */
export function loopText<T extends Authored>(item: T, account: LoopAccount | undefined): LoopText<T> | undefined {
  if (account === undefined || !wroteIt(item, account)) return undefined;
  return Object.defineProperty({ ...item }, CHECKED, { value: { account, body: item.body } }) as LoopText<T>;
}

/** The items `account` wrote, in order, as text the loop's readers trust. */
export function loopTexts<T extends Authored>(items: ReadonlyArray<T>, account: LoopAccount | undefined): Array<LoopText<T>> {
  return items.flatMap((item) => loopText(item, account) ?? []);
}

/** The whole body of the loop's own text, quotes and all: to show, to hand to a run, or to compare. Not to search for a marker. */
export function wholeBody(text: LoopText): string {
  // A copy of checked text, or one whose body or author was replaced after the check, is not checked text.
  const checked = text[CHECKED];
  if (checked?.body !== text.body || !sameLogin((text as Authored).author, checked.account)) throw new Error('This text was not checked to be the loop\'s own (loopText, loopTexts), so nothing is read from it.');
  return text.body;
}

/* ------------------------------------------------------------------- placement */

declare const COMPOSED: unique symbol;
/** A comment or issue body ready to post, which only `loopComment` makes. */
export type LoopComment = string & { readonly [COMPOSED]: true };

/** Text that opens no HTML comment, so nothing in it can be read as a marker. It shows as it was written. */
export function harmless(text: string): string {
  return text.replaceAll('<!--', '&lt;!--');
}

/** A line that is one HTML comment and nothing else, which is how the loop writes every marker. */
const MARKER_LINE = /^ {0,3}<!--(?:(?!-->).)*-->\s*$/;

/**
 * The one place a comment or issue body the loop posts is put together.
 *
 * `text` is everything a person reads, whoever wrote it: a model, a ticket, a command's
 * output or the loop. All of it is made harmless, so a marker copied into it is only text.
 * The loop's own markers go in `opening` or `closing`, where the readers look for them.
 */
export function loopComment(parts: { opening?: string[]; text: string | string[]; closing?: string[]; signature?: string }): LoopComment {
  const { opening = [], closing = [], signature } = parts;
  if (closing.length > 0 && !signature?.includes(LOOP_SIGNATURE)) throw new Error('A closing marker is read only above the loop\'s signature.');
  const stray = [...opening, ...closing].find((m) => !MARKER_LINE.test(m));
  if (stray !== undefined) throw new Error(`Not a marker on a line of its own: ${JSON.stringify(stray)}`);
  const text = harmless(Array.isArray(parts.text) ? parts.text.join('\n') : parts.text);
  return [
    ...opening,
    text,
    ...(closing.length > 0 ? ['', ...closing] : []),
    ...(signature !== undefined ? [`— ${harmless(signature)}`] : []),
  ].join('\n') as LoopComment;
}

const linesOf = (body: string): string[] => body.replace(/\r\n?/g, '\n').split('\n');

/** The first and last lines of each code block. One nobody closed is left as text, so that what follows it is still judged. */
function codeBlocks(lines: string[]): Array<[number, number]> {
  const closed: Array<[number, number]> = [];
  let open: { at: number; fence: string } | undefined;
  lines.forEach((line, i) => {
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!fence) return;
    if (!open) open = { at: i, fence: fence[1]! };
    else if (fence[1]![0] === open.fence[0] && fence[1]!.length >= open.fence.length && fence[2]!.trim() === '') { closed.push([open.at, i]); open = undefined; }
  });
  return closed;
}

/** The marker lines where the loop puts them: `opening` starts the body, `closing` sits right above the signature that ends it. */
function placed(body: string): { opening: string; closing: string; signed: boolean } {
  const lines = linesOf(body);
  let start = 0;
  while (start < lines.length && MARKER_LINE.test(lines[start]!)) start++;
  const skipBlank = (n: number): number => { let i = n; while (i > 0 && lines[i - 1]!.trim() === '') i--; return i; };
  const last = skipBlank(lines.length);
  const signed = last > 0 && lines[last - 1]!.startsWith('— ') && lines[last - 1]!.includes(LOOP_SIGNATURE);
  const end = signed ? skipBlank(last - 1) : last;
  let from = end;
  while (signed && from > 0 && MARKER_LINE.test(lines[from - 1]!)) from--;
  return { opening: lines.slice(0, start).join('\n'), closing: lines.slice(from, end).join('\n'), signed };
}

/** What a body says in its own words: its quoted lines, closed code blocks and code spans left out. */
function ownWords(body: string): string {
  const lines = linesOf(body);
  const code = new Set<number>();
  for (const [from, to] of codeBlocks(lines)) for (let i = from; i <= to; i++) code.add(i);
  return lines
    .filter((line, i) => !/^\s*>/.test(line) && !code.has(i))
    .join('\n')
    .split(/\n[ \t]*\n/)
    .map(withoutCodeSpans)
    .join('\n\n');
}

/** A paragraph with each code span cut to `…`. A span ends at the next run of as many backticks as it began with. */
function withoutCodeSpans(paragraph: string): string {
  const runs = [...paragraph.matchAll(/`+/g)].map((m) => ({ at: m.index, length: m[0].length }));
  const last = new Map(runs.map((run, i) => [run.length, i]));
  let out = '';
  let from = 0;
  for (let i = 0; i < runs.length; i++) {
    const open = runs[i]!;
    if (last.get(open.length)! <= i) continue;
    let j = i + 1;
    while (runs[j]!.length !== open.length) j++;
    out += `${paragraph.slice(from, open.at)}\`…\``;
    from = runs[j]!.at + open.length;
    i = j;
  }
  return out + paragraph.slice(from);
}

declare const READ_AS_THE_LOOPS: unique symbol;
/** A body cut down to what the loop itself says in it. Queue rules and the line parsers take this, so they cannot be given a raw body. */
export type LoopWords = string & { readonly [READ_AS_THE_LOOPS]: true };

/** The marker lines that open the loop's own text. */
export const openingOf = (text: LoopText): LoopWords => placed(wholeBody(text)).opening as LoopWords;
const closingOf = (text: LoopText): string => placed(wholeBody(text)).closing;

/** The loop's own words: the markers that open the text, then the rest without quotes or code and with any other marker made harmless. */
export function loopWords(text: LoopText): LoopWords {
  const body = linesOf(wholeBody(text));
  const opening = openingOf(text);
  const rest = opening === '' ? body : body.slice(opening.split('\n').length);
  return [...(opening === '' ? [] : [opening]), harmless(ownWords(rest.join('\n')))].join('\n') as LoopWords;
}

/** True when the loop's own text opens with `marker`. Every literal marker check goes through here. */
export function carries(text: LoopText, marker: string): boolean {
  return openingOf(text).split('\n').some((line) => line.trim() === marker);
}

/** True for the loop's own record keeping on a ticket, which says nothing a person was asked. */
export function isBookkeeping(text: LoopText): boolean {
  return /<!--\s*[\w.-]+-loop-(?:status|pr-status|declined)\b/.test(openingOf(text));
}

/** True when the loop's own text is a claim under the queue rules' test. */
export function isClaimText(text: LoopText, rules: { isClaim(words: LoopWords): boolean }): boolean {
  return rules.isClaim(loopWords(text));
}

/** The fingerprint of the ticket body a proposal was drafted from, or null. */
export function shapeFingerprint(text: LoopText, rules: { readShapeFingerprint(words: LoopWords): string | null }): string | null {
  return rules.readShapeFingerprint(openingOf(text));
}

/** True when a review-thread comment is a finding `/review-pr` posted, which it marks in the comment's own text. Its judgment questions block nothing. */
export function isReviewFinding(text: LoopText): boolean {
  const words = ownWords(wholeBody(text));
  return /<!--\s*manifest-dev:review-pr(?:\s|--)/.test(words) && !/<!--\s*manifest-dev:review-pr\s+judgment(?:\s|--)/.test(words);
}

// Each marker and pattern below starts as a placeholder and gets its value in
// `useMarkerPrefix` at the end of this file; a new one must be assigned there
// too. markers.test.ts fails for any that is not.

/** Another program's text as a code block, with a fence longer than any run of backticks in it. */
export function fenced(text: string): string {
  const fence = '`'.repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  return `${fence}\n${text}\n${fence}`;
}

/** Opening of the coordinator's review bookkeeping marker. */
export let REVIEW_MARKER_PREFIX = '';

/** The old prefix remains readable so reviews written before `/review-pr` migration still advance. */
const LEGACY_REVIEW_MARKER_PREFIX = 'manifest-dev:review-pr';

export interface ReviewMarker {
  sha: string;
  findings: number;
  /** Reviews written before independence was recorded read as not independent. */
  independent: boolean;
  /** Whether the marker states independence at all; one from before the field existed does not. */
  stated: boolean;
  /** `model·effort`, when the marker names it. */
  reviewer?: string;
  /** PR description read by this review; absent on historical markers. */
  bodyDigest?: string;
}

let REVIEW_MARKER_RE = /$^/g;

/** Every review marker in the loop's own comment, in order. */
export function parseReviewMarkers(text: LoopText): ReviewMarker[] {
  const out: ReviewMarker[] = [];
  for (const match of closingOf(text).matchAll(REVIEW_MARKER_RE)) {
    const fields = new Map<string, string>();
    for (const pair of (match[1] ?? '').split(/\s+/)) {
      const eq = pair.indexOf('=');
      if (eq > 0) fields.set(pair.slice(0, eq), pair.slice(eq + 1));
    }
    const sha = fields.get('sha');
    const findings = Number(fields.get('findings'));
    if (!sha || !/^[0-9a-f]{7,64}$/i.test(sha) || !Number.isInteger(findings) || findings < 0) continue;
    const reviewer = fields.get('reviewer');
    const bodyDigest = fields.get('body');
    if (bodyDigest !== undefined && !/^[0-9a-f]{64}$/i.test(bodyDigest)) continue;
    out.push({
      sha,
      findings,
      independent: fields.get('independent') === 'yes',
      stated: fields.has('independent'),
      ...(reviewer ? { reviewer } : {}),
      ...(bodyDigest ? { bodyDigest: bodyDigest.toLowerCase() } : {}),
    });
  }
  return out;
}

export function renderReviewMarker(m: Omit<ReviewMarker, 'stated'> & { reviewer: string }): string {
  return `${REVIEW_MARKER_PREFIX} sha=${m.sha} findings=${m.findings} independent=${m.independent ? 'yes' : 'no'} reviewer=${m.reviewer}${m.bodyDigest ? ` body=${m.bodyDigest}` : ''} -->`;
}

/** Old markers remain readable; a new marker must match the description it reviewed. */
export function reviewMatchesBody(marker: ReviewMarker | undefined, body: string, requireDigest = false): boolean {
  if (!marker) return false;
  if (!marker.bodyDigest) return !requireDigest;
  return marker.bodyDigest === createHash('sha256').update(body).digest('hex');
}

/** The newest review marker across a pull request's comments, oldest comment first. */
export function newestReview(comments: ReadonlyArray<LoopText>): ReviewMarker | undefined {
  for (let i = comments.length - 1; i >= 0; i--) {
    const markers = parseReviewMarkers(comments[i]!);
    if (markers.length > 0) return markers[markers.length - 1];
  }
  return undefined;
}

/** True when a marker names the given head, allowing for an abbreviated sha. */
export function markerAt(marker: ReviewMarker | undefined, head: string): boolean {
  if (!marker) return false;
  return head.toLowerCase().startsWith(marker.sha.toLowerCase()) && marker.sha.length >= 7;
}

/* --------------------------------------------------------------- fix rounds */

export let FIX_MARKER_PREFIX = '';

export interface FixMarker {
  round: number;
  /** The head the fix run started from. */
  from: string;
  /** The head after it, or the same head when it pushed nothing. */
  to: string;
}

let FIX_MARKER_RE = /$^/gi;

export function parseFixMarkers(text: LoopText): FixMarker[] {
  return [...closingOf(text).matchAll(FIX_MARKER_RE)].map((m) => ({ round: Number(m[1]), from: m[2]!, to: m[3]! }));
}

export function renderFixMarker(m: FixMarker): string {
  return `${FIX_MARKER_PREFIX} round=${m.round} from=${m.from} to=${m.to} -->`;
}

export function fixRounds(comments: ReadonlyArray<LoopText>): FixMarker[] {
  return comments.flatMap((c) => parseFixMarkers(c));
}

/* ------------------------------------------- operator instructions the loop consumed */

export let APPLIED_MARKER_PREFIX = '';
export let ACCEPTED_MARKER_PREFIX = '';

let APPLIED_MARKER_RE = /$^/gi;
let ACCEPTED_MARKER_RE = /$^/gi;

/** Which operator comment a fix run was given, so a later pass can tell it was used. */
export function renderAppliedMarker(m: { comment: number; head: string }): string {
  return `${APPLIED_MARKER_PREFIX} comment=${m.comment} head=${m.head} -->`;
}

export function appliedComments(comments: ReadonlyArray<LoopText>): number[] {
  return comments.flatMap((c) => [...closingOf(c).matchAll(APPLIED_MARKER_RE)].map((m) => Number(m[1])));
}

/** The head whose outstanding findings a person accepted. */
export function renderAcceptedMarker(head: string): string {
  return `${ACCEPTED_MARKER_PREFIX} head=${head} -->`;
}

export function acceptedHeads(comments: ReadonlyArray<LoopText>): string[] {
  return comments.flatMap((c) => [...closingOf(c).matchAll(ACCEPTED_MARKER_RE)].map((m) => m[1]!));
}

/**
 * True when a person accepted the findings standing against this exact head.
 *
 * An acceptance belongs to the latest review event at that head, not only to
 * the commit: a new same-head review of a changed description may find new work.
 * A push or a later review requires a new human acceptance.
 */
export function findingsAcceptedAt(comments: ReadonlyArray<LoopText>, head: string): boolean {
  let reviewedAt = -1;
  let acceptedAt = -1;
  comments.forEach((comment, index) => {
    if (parseReviewMarkers(comment).some((marker) => markerAt(marker, head))) reviewedAt = index;
    if (acceptedHeads([comment]).some((sha) => head.toLowerCase().startsWith(sha.toLowerCase()) && sha.length >= 7)) acceptedAt = index;
  });
  return reviewedAt >= 0 && acceptedAt > reviewedAt;
}

/**
 * The newest comment in which a person said something, or undefined where none did.
 *
 * Only comments `by` wrote count, compared without regard to case. Where that is the
 * login the loop posts as, the loop's comments are among them, and what separates the
 * two is that every comment the loop writes carries one of its markers or its
 * signature, and a person's carries neither.
 *
 * A comment that only quotes is not one of these. Quote reply with nothing typed
 * under it leaves a comment whose every line is the loop's, and handing that back
 * to a fix run as an instruction would spend a round on the loop's own output.
 */
export function operatorComment<C extends Authored & { id: number }>(
  comments: ReadonlyArray<C>,
  /** The login whose comments count; with none resolved, none do. */
  by: string | undefined,
  /** The login the loop posts as: only its comments are read for the loop's marks. */
  account: LoopAccount | undefined,
): C | undefined {
  for (let i = comments.length - 1; i >= 0; i--) {
    const c = comments[i]!;
    if (!wroteIt(c, by)) continue;
    if (writtenByLoop(c, account)) continue;
    if (saysNothing(c.body)) continue;
    return c;
  }
  return undefined;
}

/** The operator's newest comment, unless a fix run has already been given it. */
export function unconsumedInstruction<C extends Authored & { id: number }>(
  comments: ReadonlyArray<C>,
  own: ReadonlyArray<LoopText>,
  /** Whose comments count: the operator's on a pull request the loop opened, its author's on one it did not. */
  by: string,
  account: LoopAccount | undefined,
): C | undefined {
  const comment = operatorComment(comments, by, account);
  if (!comment) return undefined;
  return appliedComments(own).includes(comment.id) ? undefined : comment;
}

export let REVIEW_AGAIN_MARKER_PREFIX = '';

/**
 * Where the review count of a pull request the loop did not open starts over.
 *
 * `counted` is how many distinct heads the loop had run a review at when a
 * person asked for more, so what it counts afterwards is the heads past that many,
 * whatever any clock says.
 */
export interface ReviewRestart {
  head: string;
  counted: number;
}

let REVIEW_AGAIN_MARKER_RE = /$^/gi;

export function renderReviewAgainMarker(m: ReviewRestart): string {
  return `${REVIEW_AGAIN_MARKER_PREFIX} head=${m.head} counted=${m.counted} -->`;
}

/** The newest restart a person asked for, or undefined where the count has never restarted. */
export function newestReviewRestart(comments: ReadonlyArray<LoopText>): ReviewRestart | undefined {
  const restarts = comments.flatMap((c) => [...closingOf(c).matchAll(REVIEW_AGAIN_MARKER_RE)].map((m) => ({ head: m[1]!, counted: Number(m[2]) })));
  return restarts.at(-1);
}

export let DECLINED_MARKER_PREFIX = '';

let DECLINED_MARKER_RE = /$^/gi;

/** Names the answer the loop gave to an operator label it did not carry out, and the situation it answered. */
export function renderDeclinedMarker(m: { label: string; key: string }): string {
  return `${DECLINED_MARKER_PREFIX} label=${m.label} key=${m.key} -->`;
}

/** The key of the newest answer given for a label, so the same situation is answered once rather than every pass. */
export function newestDeclinedKey(comments: ReadonlyArray<LoopText>, label: string): string | undefined {
  const keys = comments.flatMap((c) => [...closingOf(c).matchAll(DECLINED_MARKER_RE)].filter((m) => m[1] === label).map((m) => m[2]!));
  return keys.at(-1);
}

/** Marks the one-time grace-close warning the loop posts on a merged ticket without the close label. */
export let CLOSE_WARNING_MARKER = '';

/**
 * True when a comment is the loop's: the account the loop posts as wrote it, and it
 * is signed or carries any marker with the prefix, the queue rules' included. A
 * signature in another account's comment is not authorship.
 *
 * GitHub's "Quote reply" copies the comment being answered into the new one, markers
 * and signature and all, and the reply is the one place an operator is most likely to
 * write an instruction. So only what the comment says in its own words is judged.
 */
export function writtenByLoop(comment: Authored, account: LoopAccount | undefined): boolean {
  const own = loopText(comment, account);
  if (!own) return false;
  if (placed(own.body).signed) return true;
  const words = ownWords(own.body);
  return words.includes(LOOP_SIGNATURE) || words.includes(`<!-- ${prefix}-`);
}

/** True when a comment is only quotes. */
export function saysNothing(body: string): boolean {
  return linesOf(body).every((line) => /^\s*(?:>|$)/.test(line));
}

/* ----------------------------------------------------------- status and faults */

export let STATUS_MARKER = '';

/**
 * The loop's per-pull-request status comment: one state marker, plus one change marker per recorded
 * transition. Apart from STATUS_MARKER, which marks the tracking issue's comment.
 */
export let PR_STATUS_MARKER_PREFIX = '';
let PR_STATUS_MARKER_RE = /$^/g;
let PR_STATUS_CHANGE_RE = /$^/g;

export interface PrStatusState { label: string; stage: string; cause: string; since: string }
export interface PrStatusChange { at: string; from: string; to: string; stage: string; cause: string }

export function renderPrStatusState(s: PrStatusState): string {
  return `${PR_STATUS_MARKER_PREFIX} label=${s.label} stage=${s.stage} cause=${s.cause} since=${s.since} -->`;
}

export function renderPrStatusChange(c: PrStatusChange): string {
  return `${PR_STATUS_MARKER_PREFIX}-change at=${c.at} from=${c.from} to=${c.to} stage=${c.stage} cause=${c.cause} -->`;
}

/** The state and recorded changes in a comment, or undefined when the comment is not a pull request status comment. */
export function parsePrStatus(text: LoopText): { state: PrStatusState; changes: PrStatusChange[] } | undefined {
  const m = [...closingOf(text).matchAll(PR_STATUS_MARKER_RE)].at(-1);
  if (!m) return undefined;
  const changes = [...closingOf(text).matchAll(PR_STATUS_CHANGE_RE)].map((c) => ({ at: c[1]!, from: c[2]!, to: c[3]!, stage: c[4]!, cause: c[5]! }));
  return { state: { label: m[1]!, stage: m[2]!, cause: m[3]!, since: m[4]! }, changes };
}

let FAULT_MARKER_RE = /$^/i;

export function renderFaultMarker(fingerprint: string): string {
  return `<!-- ${prefix}-loop-fault fingerprint=${fingerprint} -->`;
}

/** The fingerprint of one of the loop's own fault issues; an issue another account opened has none. */
export function parseFaultMarker(issue: LoopText): string | undefined {
  return FAULT_MARKER_RE.exec(openingOf(issue))?.[1];
}

/** Verification evidence on a release pull request, one comment per `main` head. */
export let VERIFICATION_MARKER_PREFIX = '';

export function renderVerificationMarker(head: string): string {
  return `${VERIFICATION_MARKER_PREFIX} head=${head} -->`;
}

export function verificationHeads(text: LoopText): string[] {
  return [...openingOf(text).matchAll(new RegExp(`<!--\\s*${prefix}-release-verification\\s+head=([0-9a-f]{7,64})\\s*-->`, 'gi'))].map((m) => m[1]!);
}

/* -------------------------------------------------------------------- shaping */

/** Opening of the shape stage's state line, which sits in the header of a ticket's proposal comment. */
export let SHAPE_STATE_MARKER_PREFIX = '';
let SHAPE_STATE_MARKER_RE = /$^/;

/** Marks the comment carrying the questions a shape review left for a person. */
export let SHAPE_QUESTIONS_MARKER = '';

/**
 * Where a ticket's shaping stands, as the loop recorded it after its last write:
 * - `pending`: a proposal is posted and its review has not yet produced a verdict;
 *   `attempts` counts the reviews that ran and gave none.
 * - `shaped`: the review was clean; `labels` are the ones the loop applied.
 * - `needs-human`: the review needs a person's answer, and the loop applied `loop:needs-human`.
 * `shaper` is the family that drafted the proposal, which the review must differ from.
 */
export interface ShapeState {
  state: 'pending' | 'shaped' | 'needs-human';
  shaper: 'claude' | 'pi';
  attempts: number;
  labels: string[];
  /** `model·effort` of the review the state rests on; absent while pending. */
  reviewer?: string;
  independent?: boolean;
}

export function renderShapeState(s: ShapeState): string {
  const fields = [`state=${s.state}`, `shaper=${s.shaper}`, `attempts=${s.attempts}`, `labels=${s.labels.join(',') || '-'}`];
  if (s.reviewer) fields.push(`reviewer=${s.reviewer}`, `independent=${s.independent ? 'yes' : 'no'}`);
  return `${SHAPE_STATE_MARKER_PREFIX} ${fields.join(' ')} -->`;
}

/**
 * The state line of a proposal comment, read from its opening markers only. The drafted
 * proposal below them is model output from the issue's text, so a state line inside it is
 * never read.
 */
export function parseShapeState(proposal: LoopText): ShapeState | undefined {
  const m = SHAPE_STATE_MARKER_RE.exec(openingOf(proposal));
  if (!m) return undefined;
  const fields = new Map((m[1] ?? '').split(/\s+/).map((pair) => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)] as const));
  const state = fields.get('state');
  const shaper = fields.get('shaper');
  const attempts = Number(fields.get('attempts'));
  if ((state !== 'pending' && state !== 'shaped' && state !== 'needs-human') || (shaper !== 'claude' && shaper !== 'pi')) return undefined;
  if (!Number.isInteger(attempts) || attempts < 0) return undefined;
  const labels = (fields.get('labels') ?? '-') === '-' ? [] : fields.get('labels')!.split(',');
  const reviewer = fields.get('reviewer');
  return { state, shaper, attempts, labels, ...(reviewer ? { reviewer, independent: fields.get('independent') === 'yes' } : {}) };
}

/* ----------------------------------------------------------------- merged work */

/** Marks the comment the loop posts when it closes a ticket on an assessment verdict. */
export let VERDICT_CLOSE_MARKER = '';

/** Marks the comment the loop posts when it closes a ticket whose work merged. */
export let DONE_MARKER = '';

/**
 * The ticket a pull request was opened for, from its `ticket/<n>` branch, or undefined
 * for one the loop did not open.
 *
 * Only a branch of the repository itself counts, because only an account with push
 * access can make one. A fork's owner names its branches as they like, so a fork's
 * pull request is an outside one whatever its branch is called, and so is one GitHub
 * did not say about.
 */
export function ticketOf(pr: { headRefName: string; sameRepo?: boolean }): number | undefined {
  const m = pr.sameRepo === true ? /^ticket\/(\d+)$/.exec(pr.headRefName) : null;
  return m ? Number(m[1]) : undefined;
}

/**
 * The tickets a pull request says it completes: the one it was opened for, and every
 * `Closes #n` / `Fixes #n` / `Resolves #n` (any case, any tense) that starts a line
 * of its body, optionally as a list item. Only a line that leads with the keyword
 * counts, so prose such as "this might fix #12" does not close #12. A reference
 * into another repository (`owner/repo#n`) names no ticket here.
 */
export function ticketsNamedBy(pr: { headRefName: string; sameRepo?: boolean; body: string }): number[] {
  const out = new Set<number>();
  const own = ticketOf(pr);
  if (own !== undefined) out.add(own);
  for (const m of pr.body.matchAll(/^[ \t]*(?:[-*+][ \t]+)?(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?[ \t]+#(\d+)\b/gim)) out.add(Number(m[1]));
  return [...out].sort((a, b) => a - b);
}

/**
 * A marker by its shape, whoever's prefix it has: one token, a value after a colon,
 * `key=value` pairs. A hidden comment of prose is not one and stays.
 */
const ANY_MARKER = String.raw`<!--\s*[a-z][\w.-]*(?::\s*[^\s>]+)?(?:\s+[\w-]+=[^\s>]*)*\s*-->`;

/** A body as a person reads it, its markers taken out. Parsing, pins and tokens keep the exact text. */
export function withoutMarkers(body: string): string {
  return body
    .replace(new RegExp(`^[ \\t]*${ANY_MARKER}[ \\t]*(?:\r?\n|$)`, 'gim'), '')
    .replace(new RegExp(ANY_MARKER, 'gi'), '')
    .trim();
}

/* ----------------------------------------------------------------- the prefix */

/** The name the loop signs claims and commit trailers with: `<prefix>-loop`. */
export const loopName = (): string => `${prefix}-loop`;

/** Point every marker at a repository's prefix. Called when its policy is read; idempotent. */
export function useMarkerPrefix(next: string): void {
  prefix = next;
  const p = escapeRe(next);
  REVIEW_MARKER_PREFIX = `<!-- ${next}-loop-review`;
  REVIEW_MARKER_RE = new RegExp(`<!--\\s*(?:${p}-loop-review|${escapeRe(LEGACY_REVIEW_MARKER_PREFIX)})\\s+([^>]*?)\\s*-->`, 'g');
  FIX_MARKER_PREFIX = `<!-- ${next}-loop-fix`;
  FIX_MARKER_RE = new RegExp(`<!--\\s*${p}-loop-fix\\s+round=(\\d+)\\s+from=([0-9a-f]{7,64})\\s+to=([0-9a-f]{7,64})\\s*-->`, 'gi');
  APPLIED_MARKER_PREFIX = `<!-- ${next}-loop-applied`;
  APPLIED_MARKER_RE = new RegExp(`<!--\\s*${p}-loop-applied\\s+comment=(\\d+)\\s+head=([0-9a-f]{7,64})\\s*-->`, 'gi');
  ACCEPTED_MARKER_PREFIX = `<!-- ${next}-loop-accepted`;
  ACCEPTED_MARKER_RE = new RegExp(`<!--\\s*${p}-loop-accepted\\s+head=([0-9a-f]{7,64})\\s*-->`, 'gi');
  REVIEW_AGAIN_MARKER_PREFIX = `<!-- ${next}-loop-review-again`;
  REVIEW_AGAIN_MARKER_RE = new RegExp(`<!--\\s*${p}-loop-review-again\\s+head=([0-9a-f]{7,64})\\s+counted=(\\d+)\\s*-->`, 'gi');
  DECLINED_MARKER_PREFIX = `<!-- ${next}-loop-declined`;
  DECLINED_MARKER_RE = new RegExp(`<!--\\s*${p}-loop-declined\\s+label=([\\w:-]+)\\s+key=([0-9a-f]{8,64})\\s*-->`, 'gi');
  CLOSE_WARNING_MARKER = `<!-- ${next}-loop-close-warning -->`;
  VERDICT_CLOSE_MARKER = `<!-- ${next}-loop-verdict-close -->`;
  STATUS_MARKER = `<!-- ${next}-loop-status -->`;
  PR_STATUS_MARKER_PREFIX = `<!-- ${next}-loop-pr-status`;
  PR_STATUS_MARKER_RE = new RegExp(`<!--\\s*${p}-loop-pr-status\\s+label=(\\S+)\\s+stage=(\\S+)\\s+cause=(\\S+)\\s+since=(\\S+)\\s*-->`, 'g');
  PR_STATUS_CHANGE_RE = new RegExp(`<!--\\s*${p}-loop-pr-status-change\\s+at=(\\S+)\\s+from=(\\S+)\\s+to=(\\S+)\\s+stage=(\\S+)\\s+cause=(\\S+)\\s*-->`, 'g');
  FAULT_MARKER_RE = new RegExp(`<!--\\s*${p}-loop-fault\\s+fingerprint=([0-9a-f]{16,64})\\s*-->`, 'i');
  VERIFICATION_MARKER_PREFIX = `<!-- ${next}-release-verification`;
  DONE_MARKER = `<!-- ${next}-loop-done -->`;
  SHAPE_STATE_MARKER_PREFIX = `<!-- ${next}-loop-shape-state`;
  SHAPE_STATE_MARKER_RE = new RegExp(`<!--\\s*${p}-loop-shape-state\\s+([^>]*?)\\s*-->`);
  SHAPE_QUESTIONS_MARKER = `<!-- ${next}-loop-shape-questions -->`;
}

function escapeRe(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

useMarkerPrefix(prefix);
