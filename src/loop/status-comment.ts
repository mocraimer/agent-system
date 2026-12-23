import { createHash } from 'node:crypto';
import { RUN_UNCONFIRMED } from './context.js';
import { GRANT_AGAIN } from './grant.js';
import { EVERY_PASS } from './github.js';
import type { PullRequest, Store } from './github.js';
import { situationsByPull, STATUS_BLOCKED, STATUS_NEEDS_HUMAN, STATUS_READY, STATUS_SKIPPED, STATUS_WORKING } from './labels.js';
import type { Situation } from './labels.js';
import { LOOP_SIGNATURE, loopComment, loopTexts, parsePrStatus, writtenByLoop, renderPrStatusChange, renderPrStatusState } from './markers.js';
import type { LoopAccount, LoopComment, PrStatusChange } from './markers.js';
import type { StagePlan } from './types.js';

/**
 * One editable comment per pull request that says why the loop has it in the state its label shows.
 *
 * A label says where a pull request is, not why, and the reason otherwise lives only in the operator's
 * pass log. The comment is written when a pull request first needs a person, is ready for a merge or is
 * refused, then edited in place, so the timeline never fills with one comment per transition. It changes
 * when the label, the stage or the kind of reason changes, and never for a number that merely moved.
 */

const RECENT = 5;

interface Cause { cause: string; why: string; next: string }

/** Digits and whitespace out, so a percentage or a count that moved does not read as a new situation. */
const normal = (text: string): string => text.replace(/\d+(\.\d+)?/g, '#').replace(/\s+/g, ' ').trim();
const trim = (text: string, n = 160): string => (text.length > n ? `${text.slice(0, n - 1).trimEnd()}…` : text);

/** The short form of each kind of reason, as the change history names it. */
const SHORT: Record<string, string> = {
  'working': 'the loop is working on it',
  'no-independent-tier': 'no independent reviewer reachable',
  'no-independent-tier-unsettled': 'no independent reviewer reachable, one on a run still to be settled',
  'no-tier': 'no model tier has room',
  'no-authority': 'no authority for the action',
  'release-check': 'release check failed or unclear',
  'review-limit': 'review limit reached',
  'stale-review': 'review is for an older description',
  'stop-line': 'stop-line ends before this stage',
  'no-progress': 'a fix round made no progress',
  'round-cap': 'fix rounds used up',
  'fix-attempts': 'fix attempts used up',
  'no-opinion': 'no stage spoke for it',
  'review-attempts': 'review attempts used up',
  'review-uncertain': 'a review run is not confirmed stopped',
  'review-attempts-unsettled': 'review attempts used up, one on a run still to be settled',
  'review-held-unsettled': 'one reviewer waits on a run still to be settled and no other can start',
  'review-held': 'one reviewer is used up and no other can start',
};
const shortOf = (cause: string): string => SHORT[cause] ?? (cause.startsWith('skipped-') ? 'the loop does not act on it' : cause.startsWith('unsettled-') ? 'waits on a run still to be settled' : cause.startsWith('grant-') ? '`auto` does not cover the ticket as it is' : 'another reason');

/** What a person can do about findings the fix stage will not take further. */
const DECIDE = 'Needs you: read the review, then push a fix, or write what you want in a comment and add `apply-comment`, or add `accept-findings` to accept what stands.';

/** The kind of reason, in plain words, for the situations the stages actually produce. */
export function causeOf(s: Situation): Cause {
  const { label, stage, reason } = s;
  const wait = 'The loop tries again on a later pass. Nothing is needed from you.';
  if (label === STATUS_WORKING) return { cause: 'working', why: 'The loop is moving this pull request.', next: 'Nothing is needed from you.' };
  if (label === STATUS_SKIPPED) {
    return { cause: `skipped-${stage}`, why: `The loop does not act on this pull request: ${trim(reason)}`, next: 'Nothing is needed from you unless you want the loop to take it up.' };
  }
  // A run a person has to settle is a cause of its own, so settling it rewrites the comment.
  const unsettled = reason.includes(RUN_UNCONFIRMED) || /still to be settled/.test(reason);
  const settle = 'The loop tries again on a later pass. The run named above is yours to settle.';
  if (reason.endsWith(GRANT_AGAIN)) {
    // Whole, never trimmed: the end is what the person has to do. Keyed on who and when, so another change rewrites it.
    return {
      cause: `grant-${createHash('sha256').update(reason).digest('hex').slice(0, 10)}`,
      why: `The ${stage} stage works from the ticket's granted text, and that grant does not stand — ${reason.slice(0, -GRANT_AGAIN.length).trimEnd()}`,
      next: `Needs you: ${GRANT_AGAIN}.${unsettled ? ' The run named above is yours to settle as well.' : ''}`,
    };
  }
  if (/^no review can start at /.test(reason)) {
    return {
      cause: unsettled ? 'review-held-unsettled' : 'review-held',
      why: `The review waits for a reviewer: one independent model has already run it or has a run of it that has not ended, and no other can start now — ${reason.replace(/^no review can start at (\S+) now: /, 'at $1: ').replace(/\.$/, '')}.`,
      next: `${/no authority (on|for)|not ready:/.test(reason) ? 'The loop tries again on a later pass. A missing grant or a runtime\'s setup is yours to fix.'
        : unsettled ? settle : wait} To move it sooner, push a new commit, which the loop reviews afresh with new attempts, or review and merge it yourself.`,
    };
  }
  if (/not independent; no independent tier reachable/.test(reason)) {
    const why = 'The review exists, but only a reviewer of the author\'s own model family could run, so it does not count toward a merge.';
    return unsettled
      ? { cause: 'no-independent-tier-unsettled', why: `${why} ${reason.replace(/^.*?no independent tier reachable \((.*)\)$/s, 'The independent ones: $1.')}`, next: settle }
      : { cause: 'no-independent-tier', why, next: wait };
  }
  if (/no authority (on|for)|not ready:/.test(reason)) {
    return { cause: 'no-authority', why: `The loop has no authority, or the runtime is not ready, for what the ${stage} stage wants to do.`, next: 'Needs you: issue the grant or approval that covers it, fix the runtime\'s setup, or do the step yourself.' };
  }
  if (label === STATUS_BLOCKED && /tier unavailable|no reachable tier|no tier produced|admission/i.test(reason)) {
    return { cause: 'no-tier', why: `The ${stage} stage wanted to act, and no model tier could start (quota, concurrency or no reachable tier).`, next: `${wait} If it lasts past the quota reset, check the subscription windows.` };
  }
  if (label === STATUS_BLOCKED && (stage === 'verify' || stage === 'release')) {
    return { cause: 'release-check', why: 'The release deployment or its post-deploy checks failed, or their state is unclear.', next: 'Needs you: inspect the failed deployment or the verification comment, then resolve it.' };
  }
  if (/^no review can run at /.test(reason)) {
    const uncertain = /nobody has confirmed stopped/.test(reason);
    return {
      cause: uncertain ? 'review-uncertain' : unsettled ? 'review-attempts-unsettled' : 'review-attempts',
      why: `The review cannot go on without a person — ${reason.replace(/^no review can run at /, 'at ').replace(/; a person can: .*$/, '')}.`,
      next: `Needs you: ${uncertain ? 'the operator checks that run and settles it as above, and the loop goes on; or ' : ''}push a new commit, which the loop reviews afresh with new attempts, or review and merge it yourself.`,
    };
  }
  if (/^review limit reached/.test(reason)) {
    return { cause: 'review-limit', why: 'The loop has reviewed this pull request, which it did not open, up to its review limit.', next: 'Needs you: add the `review-again` label to allow more reviews, or review it yourself.' };
  }
  if (/does not cover the current PR description/.test(reason)) {
    return { cause: 'stale-review', why: 'The latest review was written for an older description of this pull request.', next: 'Needs you: something holds the re-review — the pull request is a draft, carries `HUMAN`, or its stop-line ends before review. Lift that and the loop re-reviews it, or review it yourself.' };
  }
  if (/^stop-line \d+ (below|<)/.test(reason)) {
    // Said first: a label that reads "ready" must not pass for "reviewed and clean".
    const first = /findings accepted/.test(reason) ? 'Findings stand against this head, and a person accepted them. '
      : stage === 'fix' ? 'Its review left findings, and the loop will not fix them. '
        : stage === 'review' ? 'The loop has not reviewed it and will not. ' : '';
    return {
      cause: 'stop-line',
      why: `${first}The loop has taken this pull request as far as this ticket type's stop-line allows: it ends before the ${stage} stage.`,
      next: 'Yours: review and merge it, or raise the stop-line in `tickets/store-config.md` to let the loop go further.',
    };
  }
  if (/^no progress/.test(reason)) {
    return { cause: 'no-progress', why: 'A fix round did not move the findings.', next: DECIDE };
  }
  if (/^fix attempts used up/.test(reason)) {
    return { cause: 'fix-attempts', why: `The loop cannot go on without a person — ${reason}.`,
      next: 'Needs you: push a fix, which the loop reviews afresh with new attempts, or add `accept-findings` to accept what stands.' };
  }
  if (/^round cap/.test(reason)) {
    return { cause: 'round-cap', why: 'The loop used all its fix rounds on this pull request.', next: DECIDE };
  }
  if (label === STATUS_NEEDS_HUMAN && reason.includes(RUN_UNCONFIRMED)) {
    // Whole, for the commands in it, and keyed on the task, so a run at another head rewrites it.
    return {
      cause: `unsettled-${createHash('sha256').update(reason).digest('hex').slice(0, 10)}`,
      why: `The ${stage} stage cannot start: ${reason}.`,
      next: 'Needs you: settle that run as above, and the loop goes on.',
    };
  }
  const key = createHash('sha256').update(`${stage}\n${normal(reason)}`).digest('hex').slice(0, 10);
  return label === STATUS_BLOCKED
    ? { cause: `blocked-${key}`, why: `The ${stage} stage wanted to act and could not.`, next: `Needs you: see the reason — ${trim(reason)}` }
    : label === STATUS_READY
      ? { cause: `ready-${key}`, why: `The ${stage} stage is done with this pull request; it waits for your merge.`, next: `Yours: review and merge it — ${trim(reason)}` }
      : { cause: `needs-human-${key}`, why: `The ${stage} stage left this pull request for a person.`, next: `Needs you: see the reason — ${trim(reason)}` };
}

const NO_OPINION: Cause = { cause: 'no-opinion', why: 'No stage had a plan for this pull request, so it waits for a person.', next: 'Needs you: review it, then merge or close it. Nothing the loop does will move it.' };

const ICON: Record<string, string> = { [STATUS_BLOCKED]: '🔴', [STATUS_NEEDS_HUMAN]: '🟡', [STATUS_READY]: '🟢', [STATUS_WORKING]: '🔵', [STATUS_SKIPPED]: '⚪' };
const WORD: Record<string, string> = {
  [STATUS_BLOCKED]: 'blocked', [STATUS_NEEDS_HUMAN]: 'needs a person', [STATUS_READY]: 'ready for your merge', [STATUS_WORKING]: 'working', [STATUS_SKIPPED]: 'skipped',
};
/** The statuses that earn a comment of their own: the loop was refused, needs a person, or is done and waits for a merge. */
const WRITTEN_FOR: readonly string[] = [STATUS_BLOCKED, STATUS_NEEDS_HUMAN, STATUS_READY];
const when = (iso: string): string => iso.slice(0, 16).replace('T', ' ') + ' UTC';
const name = (label: string): string => label.replace(/^loop:/, '');

export interface StatusView { label: string; stage: string; cause: Cause; since: string; changes: PrStatusChange[] }

export function renderStatusComment(v: StatusView, passId: string): LoopComment {
  const shown = v.changes.slice(-RECENT).reverse();
  const text = [
    `**Loop status: ${ICON[v.label] ?? ''} ${WORD[v.label] ?? name(v.label)}** (since ${when(v.since)})`,
    '',
    `**Why:** ${v.cause.why}`,
    `**Next:** ${v.cause.next}`,
    '',
    '<details>',
    '<summary>Last changes</summary>',
    '',
    ...shown.map((c) => `- ${when(c.at)}: ${c.from === 'none' ? 'first seen' : name(c.from)} → ${name(c.to)}${c.stage === 'none' ? '' : ` (${c.stage}: ${shortOf(c.cause)})`}`),
    '',
    '</details>',
  ];
  return loopComment({
    text,
    closing: [renderPrStatusState({ label: v.label, stage: v.stage, cause: v.cause.cause, since: v.since }), ...v.changes.slice(-RECENT).map(renderPrStatusChange)],
    signature: `${LOOP_SIGNATURE} in pass ${passId}`,
  });
}

/**
 * Write or edit each open pull request's status comment from what the pass's plans say.
 *
 * Called only for a pass that planned every stage, like the label sync. A pull request gets a comment
 * when it first needs a person, is ready for a merge or is refused, and no stage speaking for it is not a reason to write one.
 * One pull request failing does not stop the others, and the next pass tries again.
 */
export async function syncStatusComments(
  store: Pick<Store, 'comments' | 'createComment' | 'updateComment'>,
  pulls: readonly PullRequest[],
  base: string,
  plans: readonly StagePlan[],
  at: Date,
  passId: string,
  /** The login the loop posts as: a status comment anyone else wrote is neither read nor edited. */
  account: LoopAccount,
): Promise<string[]> {
  const found = situationsByPull(plans);
  const now = at.toISOString();
  const lines: string[] = [];
  for (const pr of pulls) {
    if (pr.baseRefName !== base) continue;
    const sit = found.get(pr.number);
    const label = sit?.label ?? STATUS_NEEDS_HUMAN;
    const stage = sit?.stage ?? 'none';
    const cause = sit ? causeOf(sit) : NO_OPINION;
    try {
      const comments = await store.comments(pr.number);
      const existing = loopTexts(comments, account).filter((c) => writtenByLoop(c, account) && parsePrStatus(c)).at(-1);
      const held = existing ? parsePrStatus(existing) : undefined;
      if (!held) {
        if (!sit || !WRITTEN_FOR.includes(label)) continue;
        const change = { at: now, from: 'none', to: label, stage, cause: cause.cause };
        await store.createComment(pr.number, renderStatusComment({ label, stage, cause, since: now, changes: [change] }, passId), EVERY_PASS);
        lines.push(`status comment: PR #${pr.number} written (${label}, ${cause.cause})`);
        continue;
      }
      const { state, changes } = held;
      if (state.label === label && state.stage === stage && state.cause === cause.cause) continue;
      const change = { at: now, from: state.label, to: label, stage, cause: cause.cause };
      await store.updateComment(existing!.id, renderStatusComment({ label, stage, cause, since: now, changes: [...changes, change].slice(-RECENT) }, passId), EVERY_PASS);
      lines.push(`status comment: PR #${pr.number} updated (${state.label} → ${label}, ${cause.cause})`);
    } catch (err) {
      lines.push(`status comment: PR #${pr.number} not written: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return lines;
}
