import { lostDispatcher } from '../core/run.js';
import type { RunRecord } from '../core/run.js';
import type { Scorecard } from '../eval/scorecard.js';
import { grantStanding, TAKEN_OFF, takenOff } from '../loop/grant.js';
import { carries, findingsAcceptedAt, fixRounds, isClaimText, loopText, loopTexts, markerAt, newestReview, parseFaultMarker, parseReviewMarkers, parseShapeState, reviewMatchesBody, SHAPE_QUESTIONS_MARKER, shapeFingerprint, ticketOf, unconsumedInstruction } from '../loop/markers.js';
import type { LoopAccount, LoopWords } from '../loop/markers.js';
import { ACCEPT_FINDINGS_LABEL, APPLY_COMMENT_LABEL, AUTO_LABEL, HUMAN_LABEL, NEEDS_HUMAN_LABEL, REVIEW_AGAIN_LABEL, STATUS_NEEDS_HUMAN } from '../loop/labels.js';
import type { LoopPolicy } from '../loop/policy.js';
import { openedByAccount } from '../loop/own-work.js';
import { onlyOwnWork, resolveStopLine, shapeGrants } from '../loop/policy.js';
import type { Classification, PassReport } from '../loop/supervisor.js';
import type { Freshness } from './reader.js';
import type { IssueFact, PullFact, SnapshotRead } from './snapshot.js';
import type { Ask, ItemMarks } from './live.js';
import { pullMarks, reviewWords, stopStage } from './marks.js';
import type { StageName } from '../loop/types.js';
import type { VerdictRecord } from './verdicts.js';
import { derivationContext, verdictsFor } from './verdicts.js';

/**
 * The board: every open ticket and pull request of the target store, placed in
 * one column for a stated reason, and the system's state in one line.
 *
 * Pure: it reads a snapshot of the store and the coordinator's records and
 * stores nothing. The console, the inbox and the loop's own notifications are all
 * views over what this returns.
 */

export type Column = 'Working' | 'Needs you' | 'In review' | 'Ready to merge' | 'not in play';
export const COLUMNS: readonly Column[] = ['Working', 'Needs you', 'In review', 'Ready to merge'];

/** The one thing the operator can do about a Needs-you item from the inbox. */
export type ActionKind =
  | 'apply-shaped' | 'apply-auto' | 'merge' | 'close-not-planned' | 'close-completed'
  | 'release-claim' | 'dismiss-fault' | 'answer-escalation' | 'open';

export interface BoardItem {
  /** `#123` or `PR #456`. */
  ref: string;
  kind: 'issue' | 'pull';
  number: number;
  title: string;
  /** Store timestamps; absence means the item age is unknown, not fresh. */
  createdAt?: string;
  updatedAt?: string;
  column: Column;
  /** The fact that placed it: a label event, a marker, a check conclusion, a run, a claim. */
  because: string;
  /** Needs-you and Ready-to-merge items: what it waits for, and the one action. */
  waitsFor?: string;
  action?: ActionKind;
  /** What the action acts on when it is not the item itself: a claim comment, an assignee. */
  actionTarget?: string;
  /** Scorecards about this item, newest first, for Inspect and the explicit verdict. */
  cards: string[];
  /** The stage the work is at; absent for what is off the line and for the loop's fault issues. */
  station?: StageName;
  /** Needs-you and Ready-to-merge items: what is asked. */
  ask?: Ask;
  /** When the wait began, where the store says. */
  since?: string;
  /** The operator's HUMAN hold is on it. */
  held?: true;
  /** Another account's, where the loop works only on its own: shown, and nothing is asked of it or offered for it. */
  leftOut?: true;
  /** A pull request's review, fix rounds and checks. */
  marks?: ItemMarks;
  /** The furthest stage the loop takes this item to by itself. */
  stopAfter?: StageName;
  url: string;
}

export type SystemStateName = 'Nothing to do' | 'Waiting' | 'Progress' | 'Stalled' | 'Breach' | 'No pass yet' | 'Needs you' | 'Blocked' | 'Unknown';

export interface SystemState {
  name: SystemStateName;
  /** The current operator-facing reason, not just the last loop classification. */
  because: string;
  /** Loop activity is separate from the number of decisions waiting on a person. */
  loop: { status: 'running' | 'blocked' | 'waiting' | 'unknown'; running: number; blocked: number };
  lastPass?: { id: string; endedAt: string; classification: Classification; dryRun: boolean };
}

export interface RunInFlight {
  runId: string;
  taskId: string;
  runtime: string;
  startedAt: string;
  /** Its dispatcher is gone, so nothing will end it: a person has to settle it. */
  lost?: true;
}

/** The runs recorded as running, each marked where its dispatcher is gone; not one of `stale`, of which only an old read is held. */
export function runsInFlight(runs: RunRecord[], stale: string[] = []): RunInFlight[] {
  return runs.filter((r) => r.status === 'running')
    .map((r) => ({ runId: r.id, taskId: r.taskId, runtime: r.runtime, startedAt: r.startedAt, ...(!stale.includes(r.id) && lostDispatcher(r) ? { lost: true as const } : {}) }));
}

/** The coordinator's side of the facts. */
export interface CoordinatorFacts {
  runsInFlight: RunInFlight[];
  scorecards: Scorecard[];
  lastPass?: PassReport;
  paused: Record<string, { by: string; at: string }>;
}

/** The target repository's own markers, from its queue modules. */
export interface StoreRules {
  SHAPE_MARKER: string;
  issueBodyHash(body: string): string;
  readShapeFingerprint(comment: LoopWords): string | null;
  isClaim(comment: LoopWords): boolean;
}

export interface Board {
  repo: string;
  /** When the snapshot behind the columns was read. */
  snapshotAt?: string;
  /** Set when the latest read failed: the columns are the last good snapshot's, or empty when there is none. */
  stale?: { error: string; ageSeconds?: number; failedAt: string };
  /** Set by the console server, whose answers may be older than the request: when the store was read and whether a read is running. */
  freshness?: Freshness;
  state: SystemState;
  items: BoardItem[];
  counts: Record<Column, number>;
  verdicts: VerdictRecord[];
  paused: Record<string, { by: string; at: string }>;
}

export interface BoardInput {
  read: SnapshotRead;
  coordinator: CoordinatorFacts;
  rules: StoreRules;
  policy: LoopPolicy;
  /** The snapshot was saved by an earlier run of the console and not read again yet. */
  saved?: boolean;
}

const DEV_RUNG = 'dev';
const FIX_RUNG = 'clean';
const MERGEABLE_WORDS: Record<PullFact['mergeable'], string> = { MERGEABLE: 'mergeable', CONFLICTING: 'merge conflicts', UNKNOWN: 'mergeability not known yet' };
const TRACKING_LABEL = 'effort';

/** Which stage's task ids belong to an item, so a run in flight can be matched to it. */
function tasksFor(kind: 'issue' | 'pull', n: number): RegExp {
  return kind === 'issue' ? new RegExp(`^loop-(sweep|shape(?:-review)?)-${n}(-|$)`) : new RegExp(`^loop-(review|fix|merge)-pr${n}-`);
}

function cardsFor(cards: Scorecard[], ref: string): string[] {
  return cards.filter((c) => c.loop?.item === ref).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((c) => c.id);
}

type Placement = Omit<BoardItem, 'ref' | 'kind' | 'number' | 'title' | 'cards' | 'url'>;

/** The structured half of a placement: where the work is, what is asked, since when. */
const at = (station: StageName | undefined, ask?: Ask, since?: string): Pick<BoardItem, 'station' | 'ask' | 'since'> =>
  ({ ...(station ? { station } : {}), ...(ask ? { ask } : {}), ...(since ? { since } : {}) });

const labeled = (issue: IssueFact, label: string): string | undefined =>
  [...issue.events].reverse().find((e) => e.type === 'labeled' && e.label === label)?.at;

const runStage = (taskId: string): StageName | undefined =>
  /^loop-(shape|assess|sweep|review|fix|merge)(?:-|$)/.exec(taskId)?.[1] as StageName | undefined;

/**
 * An item one of whose runs lost its dispatcher waits for whoever can settle that run, even while a
 * claim or a queued review would place it elsewhere. A live run still counts as work, and an item
 * already offered to a person keeps what it asks for.
 */
function withLostRun(input: BoardInput, kind: 'issue' | 'pull', n: number, placed: Placement): Placement {
  const mine = input.coordinator.runsInFlight.filter((r) => tasksFor(kind, n).test(r.taskId));
  const lost = mine.find((r) => r.lost);
  if (!lost || mine.some((r) => !r.lost)) return placed;
  const because = `run ${lost.runId} (${lost.taskId}) on ${lost.runtime} since ${lost.startedAt} is still recorded as running, but the process that started it is gone`;
  const settle = `\`agentsys ${lost.runtime === 'pi-local' ? 'resolve-pi' : 'recover'}\` settles it`;
  if (placed.column === 'Needs you' || placed.column === 'Ready to merge') return { ...placed, because: `${placed.because}; ${because}; once it has stopped, ${settle}` };
  return {
    column: 'Needs you', action: 'open', because, ...at(runStage(lost.taskId), 'settle-run'),
    waitsFor: `a person to confirm that run ${lost.runId} stopped; then ${settle}`,
  };
}

function placeIssue(issue: IssueFact, input: BoardInput, openPulls: PullFact[], closedPulls: PullFact[]): Placement {
  const { rules } = input;
  const labels = issue.labels;
  const needs = (waitsFor: string, action: ActionKind, because: string, actionTarget?: string) => ({
    column: 'Needs you' as const, waitsFor, action, because, ...(actionTarget ? { actionTarget } : {}),
  });

  const account = input.read.snapshot?.account;
  const own = loopText(issue, account);
  if (own && parseFaultMarker(own) !== undefined) {
    return { ...needs('a person to read the fault and close it', 'dismiss-fault', `the loop's fault issue: ${issue.title}`), ...at(undefined, 'read-fault', issue.createdAt) };
  }
  if (labels.includes(TRACKING_LABEL)) return { column: 'not in play', because: `tracking issue (label \`${TRACKING_LABEL}\`)` };
  if (labels.includes('question')) return { column: 'not in play', because: 'question ticket (label `question`)' };
  if (labels.includes('escalated')) {
    const event = [...issue.events].reverse().find((e) => e.type === 'labeled' && e.label === 'escalated');
    const by = input.coordinator.scorecards.filter((c) => c.loop?.item === `#${issue.number}` && c.loop.escalated)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]?.loop!.stage as StageName | undefined;
    return { ...needs('an answer to the escalation', 'answer-escalation', `labeled escalated${event ? ` by ${event.actor} ${event.at}` : ''}`), ...at(by ?? 'sweep', 'answer', event?.at) };
  }
  const running = input.coordinator.runsInFlight.find((r) => !r.lost && tasksFor('issue', issue.number).test(r.taskId));
  if (running) return { column: 'Working', because: `run ${running.runId} (${running.taskId}) in flight on ${running.runtime} since ${running.startedAt}` };
  const comments = loopTexts(issue.comments, account);
  const claim = comments.filter((c) => isClaimText(c, rules)).pop();
  if (issue.assignees.length > 0) {
    return { ...needs(`the assignee (${issue.assignees.join(', ')}) or a release back to the loop`, 'release-claim', `human assignee: ${issue.assignees.join(', ')}`, `assignee:${issue.assignees.join(',')}`), ...at('sweep', 'release-claim', claim?.createdAt) };
  }
  if (labels.includes('HUMAN')) {
    const station = claim || (labels.includes('shaped') && labels.includes('auto')) ? 'sweep' : labels.includes('shaped') ? 'assess' : 'shape';
    return { column: 'not in play', because: 'label HUMAN: left to a person, outside the loop', held: true, ...at(station, undefined, labeled(issue, 'HUMAN')) };
  }

  const inEffort = labels.some((l) => l.startsWith('effort:'));
  // The tickets the sweep takes: where the shape stage grants, those in no effort too.
  const standing = labels.includes(AUTO_LABEL) && (inEffort || shapeGrants(input.policy) !== 'none') ? grantStanding(issue, account) : undefined;
  const ungranted = standing && !standing.ok
    ? { ...needs('a new grant: `auto` does not cover the ticket as it is now', 'open', standing.reason), ...at(claim ? 'sweep' : 'assess', 'look') } : undefined;

  if (claim) {
    const open = openPulls.find((p) => ticketOf(p) === issue.number);
    if (open) return { column: 'not in play', because: `claimed; its pull request #${open.number} is on the board` };
    const merged = closedPulls.find((p) => ticketOf(p) === issue.number && p.state === 'MERGED');
    if (merged) {
      return { ...needs('closing: its pull request merged', 'close-completed', `claimed; pull request #${merged.number} merged${merged.mergedBy ? ` by ${merged.mergedBy}` : ''}${merged.mergedAt ? ` ${merged.mergedAt}` : ''}`), ...at('close', 'close', merged.mergedAt) };
    }
    if (ungranted) return ungranted;
    return { column: 'Working', because: `claimed by the loop (comment ${claim.id}, ${claim.createdAt}); no run in flight — the next pass recovers it`, ...at('sweep', undefined, claim.createdAt) };
  }

  if (ungranted) return ungranted;
  if (labels.includes(NEEDS_HUMAN_LABEL)) {
    const asked = comments.filter((c) => carries(c, SHAPE_QUESTIONS_MARKER)).pop();
    return { ...needs(`answers to the shape review's questions, then \`${NEEDS_HUMAN_LABEL}\` removed`, 'open', asked ? `questions in comment ${asked.id}, ${asked.createdAt}` : `carries ${NEEDS_HUMAN_LABEL}`), ...at('shape', 'answer', asked?.createdAt ?? labeled(issue, NEEDS_HUMAN_LABEL)) };
  }
  if (labels.includes('shaped')) {
    if (labels.includes('auto')) return { column: 'not in play', because: 'granted `auto`; queued for the sweep', ...at('sweep', undefined, labeled(issue, 'auto')) };
    const shaped = [...issue.events].reverse().find((e) => e.type === 'labeled' && e.label === 'shaped');
    const by = `labeled shaped${shaped ? ` by ${shaped.actor} ${shaped.at}` : ''}`;
    if (inEffort) return { ...needs('a decision on `auto`', 'apply-auto', `${by}; assessment awaits a grant`), ...at('assess', 'let-build', shaped?.at) };
    // No assessment covers a ticket in no effort, so the console has none to grant on; the shape review is the evidence.
    return { ...needs('a decision on `auto`, on GitHub', 'open', `${by}; in no effort — the shape review in its proposal is the evidence`), ...at('assess', 'look', shaped?.at) };
  }
  const proposal = comments.filter((c) => carries(c, rules.SHAPE_MARKER)).pop();
  const left = shapeGrants(input.policy) !== 'none' && takenOff(issue) ? { column: 'not in play' as const, because: TAKEN_OFF } : undefined;
  if (proposal && shapeFingerprint(proposal, rules) === rules.issueBodyHash(issue.body)) {
    const state = parseShapeState(proposal);
    if (left && (state?.state === 'pending' || state?.state === 'needs-human')) return left;
    if (state?.state === 'pending') return { column: 'not in play', because: `proposal comment ${proposal.id} awaits its shape review (${state.attempts} without a verdict); queued for the shape stage`, ...at('shape', undefined, proposal.createdAt) };
    if (state?.state === 'needs-human') return { column: 'not in play', because: `answered: \`${NEEDS_HUMAN_LABEL}\` removed; queued for the shape stage to reshape`, ...at('shape') };
    return { ...needs('`shaped`, or closing as not planned', 'apply-shaped', `proposal comment ${proposal.id} matches the current body`), ...at('shape', 'approve', proposal.createdAt) };
  }
  if (left) return left;
  return { column: 'not in play', because: proposal ? 'proposal stale: the body changed since; queued for the shape stage' : 'no proposal yet; queued for the shape stage', ...at('shape', undefined, issue.createdAt) };
}

/** The newest description repair the operator attested for this head. */
function attestedDescription(input: BoardInput, pr: PullFact) {
  return input.coordinator.scorecards.filter((c) => c.repo === input.read.snapshot?.repo)
    .flatMap((c) => c.attestedDeliveries ?? (c.loop?.attestedDelivery ? [c.loop.attestedDelivery] : []))
    .filter((d) => d.kind === 'description' && d.pr === pr.number && d.head === pr.headRefOid)
    .sort((a, b) => b.at.localeCompare(a.at))[0];
}

/** Fix rounds spent, as the fix stage counts them. */
const roundsSpent = (input: BoardInput, pr: PullFact): number =>
  Math.max(fixRounds(loopTexts(pr.comments, input.read.snapshot?.account)).length, attestedDescription(input, pr)?.round ?? 0);

/** The loop's own pull requests carry the ticket's stop-line; on any other it only reviews. */
function pullExtras(pr: PullFact, input: BoardInput, fixCap: number | undefined, station: StageName | undefined): Pick<BoardItem, 'marks' | 'stopAfter'> {
  const ticket = ticketOf(pr);
  const issue = ticket !== undefined ? [...(input.read.snapshot?.issues ?? []), ...(input.read.snapshot?.referencedIssues ?? [])].find((i) => i.number === ticket) : undefined;
  const used = roundsSpent(input, pr);
  const stopAfter = !station ? undefined : !ticket ? 'review' : issue ? stopStage(input.policy, issue.labels) : undefined;
  return {
    marks: pullMarks(pr, loopTexts(pr.comments, input.read.snapshot?.account), fixCap !== undefined && (ticket || used > 0) ? { used, allowed: fixCap } : undefined),
    ...(stopAfter ? { stopAfter } : {}),
  };
}

function placePull(pr: PullFact, input: BoardInput, fixCap: number | undefined): Placement {
  const head = pr.headRefOid;
  const short = head.slice(0, 8);
  if (pr.isDraft) return { column: 'not in play', because: 'draft' };
  const releaseBranch = input.policy.protocol.releaseBranch.value;
  if (pr.baseRefName === releaseBranch) return { column: 'not in play', because: `into ${releaseBranch}: only a person merges it, on GitHub` };
  const ticket = ticketOf(pr);
  // Closed ticket labels still govern its open pull request.
  const issue = ticket !== undefined ? [...(input.read.snapshot?.issues ?? []), ...(input.read.snapshot?.referencedIssues ?? [])].find((i) => i.number === ticket) : undefined;
  const account = input.read.snapshot?.account;
  const comments = loopTexts(pr.comments, account);
  const review = newestReview(comments);
  const reviewedAt = [...comments].reverse().find((c) => parseReviewMarkers(c).length > 0)?.createdAt;
  if ([...(pr.labels ?? []), ...(issue?.labels ?? [])].includes(HUMAN_LABEL)) {
    const station = !review || !markerAt(review, head) ? 'review' : review.findings > 0 ? 'fix' : 'merge';
    return { column: 'Needs you', waitsFor: 'the operator; the HUMAN hold keeps this outside the loop', action: 'open', because: 'carries HUMAN; no automated fix or merge is offered', held: true, ...at(station) };
  }
  if (pr.checks === 'failure') {
    return { column: 'Needs you', waitsFor: 'a look at the failing checks', action: 'open', because: `checks failed at ${short}`, ...at('fix', 'look') };
  }
  const running = input.coordinator.runsInFlight.find((r) => !r.lost && tasksFor('pull', pr.number).test(r.taskId));
  if (running) return { column: 'Working', because: `run ${running.runId} (${running.taskId}) in flight on ${running.runtime} since ${running.startedAt}` };

  // Queued for a review, unless the loop says it cannot give one: its label is then the only sign of it here.
  const awaitsReview = (because: string): ReturnType<typeof placePull> => ((pr.labels ?? []).includes(STATUS_NEEDS_HUMAN)
    && (ticket || !(pr.labels ?? []).includes(REVIEW_AGAIN_LABEL))
    ? { column: 'Needs you', waitsFor: 'a person: the loop cannot review this head', action: 'open', because: `carries ${STATUS_NEEDS_HUMAN}; its status comment says why. ${because}`, ...at('review', 'look', reviewedAt) }
    : { column: 'In review', because, ...at('review', undefined, reviewedAt) });
  const attested = attestedDescription(input, pr);
  if (review && markerAt(review, head) && !reviewMatchesBody(review, pr.body ?? '', true)) {
    return awaitsReview(`The review does not establish it covers the current description at ${short}; an independent review of these bytes is needed. This is not a clean review.`);
  }
  if (!review || !markerAt(review, head)) {
    // A pull request the loop did not open that it has stopped reviewing is waiting on a person, not on a review.
    if (!ticket && (pr.labels ?? []).includes(REVIEW_AGAIN_LABEL)) {
      return { column: 'In review', because: `${REVIEW_AGAIN_LABEL} is on it; the next pass restarts the review count (head ${short})`, ...at('review') };
    }
    if (!ticket && (pr.labels ?? []).includes(STATUS_NEEDS_HUMAN)) {
      return {
        column: 'Needs you', waitsFor: 'a person: the loop has stopped reviewing this pull request', action: 'open',
        because: `carries ${STATUS_NEEDS_HUMAN} and no review at ${short}; its status comment says why, and ${REVIEW_AGAIN_LABEL} brings back a pull request stopped at its review limit`,
        ...at('review', 'look', reviewedAt),
      };
    }
    return awaitsReview(review ? `review pending: the newest review is at ${review.sha.slice(0, 8)}, the head is ${short}` : `review pending: never reviewed (head ${short})`);
  }
  const accepted = findingsAcceptedAt(comments, head);
  const marker = `${reviewWords(review)}${accepted ? '; findings accepted by the operator for this head' : ''}`;
  if (review.findings > 0 && !accepted && (pr.labels ?? []).includes(ACCEPT_FINDINGS_LABEL)) {
    return { column: 'In review', because: `${marker}; acceptance instruction has not been pinned to this head by the loop`, ...at('fix', undefined, reviewedAt) };
  }
  if (review.findings > 0 && !accepted) {
    const roundCount = roundsSpent(input, pr);
    const last = fixRounds(comments).at(-1);
    if (!ticket) return { column: 'Needs you', waitsFor: 'its author to fix the findings', action: 'open', because: `${marker}; not a pull request the loop opened`, ...at('fix', 'look', reviewedAt) };
    if (last && head.toLowerCase().startsWith(last.from.toLowerCase()) && last.from === last.to && (attested?.round ?? 0) <= last.round) {
      return { column: 'Needs you', waitsFor: 'a person: the last fix pushed nothing', action: 'open', because: `${marker}; round ${last.round} left the head at ${short}`, ...at('fix', 'look', reviewedAt) };
    }
    if (fixCap !== undefined && roundCount >= fixCap) {
      return { column: 'Needs you', waitsFor: 'a person: the fix round cap is reached', action: 'open', because: `${marker}; ${roundCount}/${fixCap} fix rounds`, ...at('fix', 'look', reviewedAt) };
    }
    // The fix works from the ticket's granted text, so it waits while that grant does not stand. An
    // instruction is carried out without that text. The board does not know who applied `apply-comment`, so any
    // comment nobody carried out yet may be one.
    const fixRung = input.policy.rungs.find((r) => r.name === FIX_RUNG)?.number;
    const instructed = (pr.labels ?? []).includes(APPLY_COMMENT_LABEL) && pr.comments.some((c) => unconsumedInstruction(pr.comments, comments, c.author, account) !== undefined);
    const standing = issue?.labels.includes(AUTO_LABEL) && !instructed
      && fixRung !== undefined && resolveStopLine(input.policy, issue.labels).rung >= fixRung ? grantStanding(issue, account) : undefined;
    if (standing && !standing.ok) {
      return { column: 'Needs you', waitsFor: `a new grant: \`auto\` does not cover ticket #${ticket} as it is now`, action: 'open', because: `${marker}; ticket #${ticket}: ${standing.reason}`, ...at('fix', 'look', reviewedAt) };
    }
    return { column: 'In review', because: `${marker}; fix round ${roundCount + 1} next`, ...at('fix', undefined, reviewedAt) };
  }
  if (!review.independent) return awaitsReview(`${marker}; waiting for an independent reviewer`);
  const devRung = input.policy.rungs.find((r) => r.name === DEV_RUNG)?.number;
  const stop = resolveStopLine(input.policy, ticket ? issue?.labels ?? [] : []);
  const loopMerges = Boolean(ticket) && devRung !== undefined && stop.rung >= devRung;
  if (pr.checks === 'pending' || pr.checks === 'none' || pr.mergeable !== 'MERGEABLE') {
    return { column: 'In review', because: `${marker}; checks ${pr.checks}, ${MERGEABLE_WORDS[pr.mergeable]}`, ...at(loopMerges ? 'merge' : 'review', undefined, reviewedAt) };
  }
  if (loopMerges) {
    return {
      column: 'Ready to merge', waitsFor: 'the merge stage, on the next pass or now', action: 'merge',
      because: `${marker}; checks green, mergeable; stop-line ${stop.rung} reaches ${DEV_RUNG}`,
      ...at('merge', 'merge', reviewedAt),
    };
  }
  // The console merges only through the merge stage, which never goes below the
  // work's stop-line; below it, merging is a person's act on GitHub.
  return {
    column: 'Needs you',
    waitsFor: 'a person to merge it on GitHub',
    action: 'open',
    because: `${marker}; checks green, mergeable; ${ticket ? `stop-line ${stop.rung} stops below ${DEV_RUNG}, where the merge stage cannot go` : 'not a pull request the loop opened'}`,
    ...at('merge', 'merge', reviewedAt),
  };
}

function systemState(input: BoardInput, counts: Record<Column, number>): SystemState {
  const { lastPass: last, runsInFlight: recorded } = input.coordinator;
  const running = recorded.filter((r) => !r.lost).length;
  const blocked = last?.stages.reduce((n, stage) => n + stage.counts.blocked, 0) ?? 0;
  const loop: SystemState['loop'] = { status: blocked || last?.classification === 'blocked' ? 'blocked' : running ? 'running' : last ? 'waiting' : 'unknown', running, blocked };
  const details = { loop, ...(last ? { lastPass: { id: last.passId, endedAt: last.endedAt, classification: last.classification, dryRun: last.dryRun } } : {}) };
  if (input.read.stale) return { name: 'Unknown', because: `The latest read failed; the displayed store may be stale: ${input.read.stale.error}`, ...details };
  if (last?.classification === 'breach') return { name: 'Breach', because: last.because, ...details };
  if (last?.classification === 'stalled') return { name: 'Stalled', because: last.because, ...details };
  if (blocked || last?.classification === 'blocked') return { name: 'Blocked', because: blocked ? `${blocked} technical blocker(s) in the last pass; ${counts['Needs you']} item(s) need your decision.` : last!.because, ...details };
  if (counts['Needs you']) return { name: 'Needs you', because: `${counts['Needs you']} item(s) need your decision; ${running} recorded run(s) active.`, ...details };
  if (running) return { name: 'Progress', because: `${running} recorded run(s) active.`, ...details };
  const queued = counts.Working + counts['In review'] + counts['Ready to merge'];
  if (queued) return { name: 'Waiting', because: `${queued} item(s) awaiting loop work or review; no recorded run active.`, ...details };
  if (!last) return { name: 'No pass yet', because: 'the loop has recorded no pass for this repository', ...details };
  const name: SystemStateName = last.classification === 'idle-empty' ? 'Nothing to do' : last.classification === 'waiting' ? 'Waiting' : 'Progress';
  return { name, because: last.because, ...details };
}

/** Where the loop works only on its own account's items, the board shows the others and asks nothing about them. */
export function leftOut(item: { author?: string; sameRepo?: boolean }, account: LoopAccount | undefined, policy: LoopPolicy): Placement | undefined {
  if (!onlyOwnWork(policy) || openedByAccount(item, account)) return undefined;
  return { column: 'not in play', leftOut: true, because: `not opened by ${account ?? 'the account the loop posts as, which this read does not name'} in this repository, and this loop works on nothing else` };
}

/** Build the board. With no snapshot at all the columns are empty and `stale` says why; nothing is invented. */
export function buildBoard(input: BoardInput): Board {
  const { read, coordinator, policy } = input;
  const snapshot = read.snapshot;
  const fixCapRow = policy.limits.get('fix rounds per pull request');
  const fixCap = fixCapRow ? Number(fixCapRow.value) : undefined;
  const items: BoardItem[] = [];
  if (snapshot) {
    const base = `https://github.com/${snapshot.repo}`;
    for (const issue of [...snapshot.issues].sort((a, b) => a.number - b.number)) {
      const ref = `#${issue.number}`;
      const left = leftOut({ ...(issue.author !== undefined ? { author: issue.author } : {}) }, snapshot.account, policy);
      const placed = left ?? withLostRun(input, 'issue', issue.number, placeIssue(issue, input, snapshot.pulls, snapshot.referencedPulls));
      const stopAfter = placed.station ? stopStage(policy, issue.labels) : undefined;
      items.push({ ref, kind: 'issue', number: issue.number, title: issue.title, ...(issue.createdAt ? { createdAt: issue.createdAt } : {}), ...(issue.updatedAt ? { updatedAt: issue.updatedAt } : {}), ...placed, ...(stopAfter ? { stopAfter } : {}), cards: cardsFor(coordinator.scorecards, ref), url: `${base}/issues/${issue.number}` });
    }
    for (const pr of [...snapshot.pulls].sort((a, b) => a.number - b.number)) {
      const ref = `PR #${pr.number}`;
      const ticket = ticketOf(pr);
      const cards = [...cardsFor(coordinator.scorecards, ref), ...(ticket !== undefined ? cardsFor(coordinator.scorecards, `#${ticket}`).filter((id) => id.startsWith('card_loop-sweep-')) : [])];
      const cap = Number.isInteger(fixCap) ? fixCap : undefined;
      const left = leftOut({ ...(pr.author !== undefined ? { author: pr.author } : {}), sameRepo: pr.sameRepo === true }, snapshot.account, policy);
      const placed = left ?? withLostRun(input, 'pull', pr.number, placePull(pr, input, cap));
      items.push({ ref, kind: 'pull', number: pr.number, title: pr.title, ...(pr.createdAt ? { createdAt: pr.createdAt } : {}), ...(pr.updatedAt ? { updatedAt: pr.updatedAt } : {}), ...placed, ...(left ? {} : pullExtras(pr, input, cap, placed.station)), cards, url: `${base}/pull/${pr.number}` });
    }
  }
  const counts = { Working: 0, 'Needs you': 0, 'In review': 0, 'Ready to merge': 0, 'not in play': 0 } as Record<Column, number>;
  for (const item of items) counts[item.column]++;
  // A stale or saved snapshot is shown, but nothing is derived from it: a verdict read
  // off old state could credit a merge that has since been reverted, or miss a close.
  const ctx = snapshot && !read.stale && !input.saved ? derivationContext(snapshot, input.rules.SHAPE_MARKER) : undefined;
  return {
    repo: snapshot?.repo ?? coordinator.lastPass?.repo ?? '',
    ...(snapshot ? { snapshotAt: snapshot.takenAt } : {}),
    ...(read.stale ? { stale: read.stale } : {}),
    state: systemState(input, counts),
    items,
    counts,
    verdicts: verdictsFor(coordinator.scorecards.filter((c) => !snapshot || c.repo === snapshot.repo), ctx),
    paused: coordinator.paused,
  };
}

/** The issue and pull-request numbers the loop's scorecards name, so the snapshot reads the closed ones too. */
export function referencedNumbers(cards: Scorecard[]): { issues: number[]; pulls: number[] } {
  const issues = new Set<number>();
  const pulls = new Set<number>();
  for (const card of cards) {
    const loop = card.loop;
    if (!loop) continue;
    const n = Number(/#(\d+)/.exec(loop.item)?.[1]);
    if (!Number.isInteger(n)) continue;
    if (loop.item.startsWith('PR #')) pulls.add(n);
    else issues.add(n);
    const wrote = /^PR #(\d+)$/.exec(loop.wrote ?? '');
    if (wrote) pulls.add(Number(wrote[1]));
  }
  return { issues: [...issues].sort((a, b) => a - b), pulls: [...pulls].sort((a, b) => a - b) };
}
