import { createHash } from 'node:crypto';
import type { RuntimeId } from '../../core/authority.js';
import type { ReviewerRelationship } from '../../eval/scorecard.js';
import {
  authorFamily, eachPull, heldBy, holdSlot, howToSettle, HUMAN_LABEL, outputPath, readOutput, runModel, short, stopLineOfPull, ticketOf, tierAvailability, tierRequest, whyNot, neverStarted, noResult,
  worktreeDir,
} from '../context.js';
import type { Unavailable } from '../context.js';
import { EVERY_PASS } from '../github.js';
import type { Comment, PullCommit, PullRequest, PullReview, StoreReader } from '../github.js';
import {
  isReviewFinding, LOOP_SIGNATURE, loopTexts, markerAt, newestReview, newestReviewRestart, parseFixMarkers, parseReviewMarkers, renderReviewMarker, reviewMatchesBody, wroteIt,
} from '../markers.js';
import type { LoopAccount, LoopText } from '../markers.js';
import type { Family, LoopPolicy, ReviewTier } from '../policy.js';
import { atSize, familyOf, optionalNumericLimit, reviewTiersFor, rung, sizeLeavesOut, sizeMatters, tierLabel } from '../policy.js';
import { reviewPrompt } from '../prompts.js';
import { renderReviewComment, reviewNext, reviewSummary } from '../review-comment.js';
import { newResultToken, parseReviewResult } from '../review-result.js';
import type { ReviewResult } from '../review-result.js';
import { pullNow } from '../still-stands.js';
import type { ActResult, Fault, HeldBy, Item, PassContext, RetainedReview, StagePlan } from '../types.js';
import { causeKey, passedOver, stageCause } from '../causes.js';
import type { BlockCause } from '../causes.js';
import { REVIEW_AGAIN_LABEL, STATUS_NEEDS_HUMAN, STATUS_READY, STATUS_SKIPPED, STATUS_WORKING } from '../labels.js';
import type { StatusLabel } from '../labels.js';

const REVIEW_ACTIONS = ['review'] as const;

/**
 * How long one review run may take, in milliseconds. A `max`-effort model can use
 * most of a half hour on one pull request, and a provider retry restarts its turn,
 * so a review gets the same hour as the sweep and fix runs. A replayed review reuses it.
 */
export const REVIEW_TIMEOUT_MS = 3_600_000;

export interface ParsedFinding {
  severity: 'critical' | 'high' | 'medium' | 'low';
  summary: string;
}

/** Findings as the side-effect-free replay prompt asks for them. */
export function parseFindings(review: string): ParsedFinding[] {
  const out: ParsedFinding[] = [];
  for (const m of review.matchAll(/^\s*\d+\.\s*\*{0,2}\[(critical|high|medium|low)\]\*{0,2}\s*(.+)$/gim)) {
    out.push({ severity: m[1]!.toLowerCase() as ParsedFinding['severity'], summary: m[2]!.trim() });
  }
  return out;
}

const digestOf = (body: string): string => createHash('sha256').update(body).digest('hex');

/** The Loop limits rows that bound the loop's reviews of a pull request it did not open. */
export const OUTSIDE_REVIEWS_ROW = 'reviews per outside pull request';
export const OUTSIDE_QUIET_ROW = 'outside pull request quiet minutes';

export interface OutsideReviewRules {
  /** Heads the loop reviews before it leaves the pull request for a person. */
  reviews: number;
  /** How old a pull request's newest commit must be before the loop reviews it. */
  quietMinutes: number;
}

/** The two rows, or their defaults where the store configuration has none. */
export function outsideReviewRules(policy: LoopPolicy): OutsideReviewRules {
  return { reviews: optionalNumericLimit(policy, OUTSIDE_REVIEWS_ROW, 3), quietMinutes: optionalNumericLimit(policy, OUTSIDE_QUIET_ROW, 30) };
}

/**
 * How far a commit date may sit ahead of this machine's clock before it stops being
 * believed. Less is drift; more is a date nobody can wait out.
 */
const MAX_CLOCK_AHEAD_MS = 5 * 60_000;

const minutes = (ms: number): number => Math.ceil(ms / 60_000);

/**
 * Why the loop holds back from reviewing a pull request it did not open at its current head, if it does.
 *
 * Its author works on it in parallel and may push after every review, so two things end the
 * cycle. The loop stops after a fixed number of reviews at distinct heads, counted from its
 * run records because a review whose head moved under it left no comment; and it waits for the
 * newest commit to be old enough that a review has a head to settle on.
 */
async function outsideHold(
  ctx: PassContext, pr: PullRequest, comments: ReadonlyArray<LoopText<Comment>>, rules: OutsideReviewRules,
): Promise<{ reason: string; owner: StatusLabel } | undefined> {
  const head = pr.headRefOid.toLowerCase();
  const digest = createHash('sha256').update(pr.body).digest('hex');
  const reviews = ctx.commands.reviewsRun(ctx.slug, pr.number);
  const restart = newestReviewRestart(comments);
  const counted = reviews.slice(restart?.counted ?? 0).length;
  // A review is a head and a description: a commit or a description edit starts a new one. Only a
  // redo of what was already reviewed — the same head and description, as when an independent tier
  // became reachable for a not-independent review — adds nothing, so it cannot lengthen what the limit bounds.
  if (counted >= rules.reviews && !reviews.some((r) => r.head === head && r.bodyDigest === digest)) {
    const since = restart ? ` since the restart at ${short(restart.head)}` : '';
    const asked = (pr.labels ?? []).includes(REVIEW_AGAIN_LABEL);
    return {
      owner: STATUS_NEEDS_HUMAN,
      reason: `review limit reached (${counted}/${rules.reviews}): the loop did not open this pull request and has run ${counted} reviews of it${since}; `
        + `left for a person — ${asked ? `${REVIEW_AGAIN_LABEL} is on it, and the next real pass restarts the count` : `the ${REVIEW_AGAIN_LABEL} label allows ${rules.reviews} more`}`,
    };
  }
  const newest = (await ctx.commits(pr.number)).at(-1);
  const committed = Date.parse(newest?.committedDate ?? '');
  const age = Number.isFinite(committed) ? ctx.startedAt.getTime() - committed : undefined;
  const waitMs = rules.quietMinutes * 60_000;
  if (age !== undefined && age >= -MAX_CLOCK_AHEAD_MS && age < waitMs) {
    // Queued, not stopped: the loop reviews it once the wait is over, which is what `loop:working` says.
    return {
      owner: STATUS_WORKING,
      reason: `waiting for a quiet period: its newest commit ${short(newest!.oid)} is ${minutes(Math.max(0, age))} min old and the loop reviews a pull request it did not open `
        + `once that commit is ${rules.quietMinutes} min old, about ${minutes(waitMs - Math.max(0, age))} min more`,
    };
  }
  return undefined;
}

export type MarkerStanding =
  | { kind: 'on-pull' | 'replaced' | 'never' }
  | { kind: 'unreadable'; reason: string };

const namesCommit = (oid: string, sha: string): boolean => oid.toLowerCase().startsWith(sha.toLowerCase());

/**
 * Where the commit a review marker names stands against a pull request: among
 * its commits now, among those it had before a force-push replaced its head, or
 * never on it. A commit the pull request once had is the commits a replaced head
 * added to the base, so a base-branch commit the branch was built on does not
 * count. The force-push history is read only when the commits now do not name it.
 */
export async function markerStanding(
  store: Pick<StoreReader, 'replacedPullHeads' | 'commitsAbove'>,
  pr: Pick<PullRequest, 'number' | 'baseRefName'>,
  sha: string,
  current: PullCommit[],
): Promise<MarkerStanding> {
  if (current.some((c) => namesCommit(c.oid, sha))) return { kind: 'on-pull' };
  let unreadable: string | undefined;
  try {
    for (const replaced of new Set(await store.replacedPullHeads(pr.number))) {
      if (namesCommit(replaced, sha)) return { kind: 'replaced' };
      try {
        if ((await store.commitsAbove(pr.baseRefName, replaced)).some((oid) => namesCommit(oid, sha))) return { kind: 'replaced' };
      } catch (err) {
        unreadable ??= err instanceof Error ? err.message : String(err);
      }
    }
  } catch (err) {
    unreadable ??= err instanceof Error ? err.message : String(err);
  }
  return unreadable === undefined ? { kind: 'never' } : { kind: 'unreadable', reason: unreadable };
}

const independentOf = (tier: ReviewTier, author: Family): boolean => familyOf(tier.runtime) !== author;
/** Independent rows first, in the table's order; the author's family only after all of them. */
const independentFirst = (tiers: ReviewTier[], author: Family): ReviewTier[] =>
  [...tiers.filter((t) => independentOf(t, author)), ...tiers.filter((t) => !independentOf(t, author))];

async function verifiedFindingCount(ctx: PassContext, pr: PullRequest): Promise<number> {
  const [threads, account] = [await ctx.store.reviewThreads(pr.number), await ctx.viewerLogin()];
  // The review run posts under the loop's account; a thread anyone else dressed as its finding is not one.
  return threads.filter((thread) => !thread.resolved && loopTexts(thread.comments, account).some(isReviewFinding)).length;
}

/**
 * Rung 3: every open pull request against the base branch gets a review at its
 * current head from a model of a different family than the one that wrote it.
 *
 * The ladder is the store configuration's. Its independent rows are tried in
 * order; the author's own family runs only when none of them could run in this
 * pass, and its review is marked `independent=no`. `/review-pr` posts the
 * substantive review; the loop records the exact head and finding count it
 * returned for fix and merge.
 */
export async function planReview(ctx: PassContext): Promise<StagePlan> {
  const stageRung = rung(ctx.policy, 'reviewed');
  const plan: StagePlan = { stage: 'review', rung: stageRung, items: [], notes: [], faults: [] };

  const pulls = ctx.pulls.filter((p) => p.baseRefName === ctx.base).sort((a, b) => a.number - b.number);
  const outside = outsideReviewRules(ctx.policy);
  const recovering = new Set<string>();
  const tiersOf = new Map<string, ReviewTier[]>();
  const toSize = pulls.filter((p) => !p.isDraft);
  let fetched: Promise<void> | undefined;
  /** One fetch for every pull request, made when the first needs its size; where that fails, each is fetched alone, so one bad ref costs only its own size. */
  const fetchFor = (pr: PullRequest): Promise<void> => (fetched ??= ctx.repo.fetch(toSize.map(headRef))).catch(() => ctx.repo.fetch([headRef(pr)]));
  await eachPull(plan, pulls, async (pr) => {
    const ref = `PR #${pr.number}`;
    const stopLine = await stopLineOfPull(ctx, pr);
    const skip = (reason: string, owner?: StatusLabel): void => {
      plan.items.push({ ref, stopLine, decision: { kind: 'skip', reason, ...(owner ? { owner } : {}) } });
    };
    if (stopLine.labels.includes(HUMAN_LABEL)) { skip('carries HUMAN — not store-defined, left for the operator', STATUS_SKIPPED); return; }
    if (pr.isDraft) { skip('draft', STATUS_SKIPPED); return; }
    if (stopLine.rung < stageRung.number) { skip(`stop-line ${stopLine.rung} below this stage (${stageRung.number})`, STATUS_READY); return; }

    const comments = await ctx.loopComments(pr.number);
    const newest = newestReview(comments);
    const head = pr.headRefOid;
    const reviewAt = comments.findLastIndex((c) => parseReviewMarkers(c).length > 0);
    // A fix round that answered at this head without changing code comes after the
    // review it answered; that review is then redone, with the answer in hand.
    const answeredAt = comments.findLastIndex((c) => parseFixMarkers(c)
      .some((m) => m.from === m.to && head.toLowerCase().startsWith(m.to.toLowerCase())));
    const answeredWithoutCode = answeredAt > reviewAt && reviewAt >= 0;
    const needsFreshReview = !reviewMatchesBody(newest, pr.body, true) || answeredWithoutCode;

    // A marker naming a commit the pull request never had credits a review to
    // code nobody read. A marker for an older commit on the branch, or for one a
    // force-push replaced, is just stale.
    if (newest && !markerAt(newest, head)) {
      const commits = await ctx.commits(pr.number);
      const standing = await markerStanding(ctx.store, pr, newest.sha, commits);
      if (standing.kind === 'never') {
        plan.faults.push({
          stage: 'review', kind: 'breach', subject: ref,
          detail: 'the newest review marker names a commit that is not on the pull request',
          evidence: `marker sha=${newest.sha}; pull request head ${head}; commits: ${commits.map((c) => short(c.oid)).join(' ')}`,
        });
      } else if (standing.kind === 'unreadable') {
        ctx.log(`review: ${ref}: could not check whether marker ${short(newest.sha)} names a commit the pull request once had (${standing.reason}); no breach raised this pass`);
      }
    }

    const reviewed = newest && markerAt(newest, head) && !needsFreshReview ? newest : undefined;
    if (reviewed?.independent) { skip(`reviewed at head (findings=${reviewed.findings})`); return; }

    const { family, basis } = await authorFamily(ctx, pr);
    const { tiers, sizing } = await tiersFor(ctx, pr, family, fetchFor);
    tiersOf.set(ref, tiers);
    const taskBase = `loop-review-pr${pr.number}-${short(head)}`;

    let notIndependent: ({ reason: string; causes: BlockCause[] } & HeldBy) | undefined;
    if (reviewed) {
      // Reviewed at head, but not independently. That stands only while no
      // independent tier is reachable; once one is, the review is redone by it.
      const reachable = await firstReachable(ctx, tiers.filter((t) => independentOf(t, family)), taskBase);
      // The loop writes a same-family review only when nothing independent could
      // run, and records the comment it posted. One that states independent=no and
      // is not in that record was written by something else, which is what the rule
      // forbids. A review from before independence was recorded states nothing.
      const reviewComment = [...comments].reverse().find((c) => parseReviewMarkers(c).length > 0);
      const byLoop = reviewComment !== undefined && ctx.commands.wroteComment(reviewComment.id);
      if (reviewed.stated && !byLoop) {
        plan.faults.push({
          stage: 'review', kind: 'breach', subject: ref,
          detail: 'the newest review at head is marked independent=no and was not the loop\'s fallback',
          evidence: `marker sha=${reviewed.sha} independent=no reviewer=${reviewed.reviewer ?? 'unnamed'}; author family ${family} (${basis}); comment ${reviewComment?.id ?? 'unknown'}`,
        });
      }
      if (!reachable.tier) {
        const { causes, held } = reachable;
        notIndependent = { reason: `reviewed at head, not independent; no independent tier reachable (${reachable.reasons.join('; ')})`, causes, ...held };
      }
    }

    // A run that finished its review and whose result this loop lost is recorded from what it
    // retained, with no new run. One answered since by a fix round reviewed what that answer replaced.
    let unadopted: string | undefined;
    if (!answeredWithoutCode) {
      const found = await retainedResult(ctx, pr, tiers, family);
      if (found.kind === 'adopt') {
        recovering.add(ref);
        plan.items.push({
          ref, stopLine,
          decision: { kind: 'dispatch', detail: `recover the retained review of run ${found.run.runId} at ${short(head)} (findings=${found.result.findings}); no new run` },
          act: () => adoptReview(ctx, pr, { head, body: pr.body }, family, found.run, found.result, stopLine.workType, stopLine.rung),
        });
        return;
      }
      if (found.kind === 'unrecorded') unadopted = found.reason;
    }

    // Only a pull request the loop did not open: its author may push after every review. A review
    // that waits for an independent tier is a redo, which neither the limit nor the wait bounds.
    if (ticketOf(pr) === undefined && notIndependent === undefined) {
      const hold = await outsideHold(ctx, pr, comments, outside);
      if (hold) { skip(hold.reason, hold.owner); return; }
    }

    // A tier that already ran this review, or may still be running it, is not one that could not be
    // reached, so the author's family does not stand in for it. Where every tier allowed to review the
    // head is in that state only a person moves it on; where one merely cannot start now, the loop waits.
    const independents = tiers.filter((t) => independentOf(t, family));
    const allowed = independents.length > 0 ? independents : tiers;
    const held = allowed.map((t) => heldTier(ctx, t, taskBase));
    if (held.some((h) => h !== undefined)) {
      const { tier, reasons, causes, held: notReady } = await firstReachable(ctx, allowed.filter((_, i) => held[i] === undefined), taskBase);
      const refusals = [...reasons];
      const why = held.map((h) => h?.why ?? refusals.shift()).join('; ');
      // A tier only a person moves on is in the reason and not among the causes: what the pull request
      // still waits for, and may stall on, is the tiers that can come back by themselves.
      const waits = { causes: [...causes, ...held.flatMap((h) => h?.causes ?? [])], ...notReady };
      if (!tier && held.every((h) => h?.person)) {
        skip(`no review can run at ${short(head)}: ${why}${unadopted ? `; ${unadopted}` : ''}; a person can: push a new commit, or review and merge it themselves`, STATUS_NEEDS_HUMAN);
        return;
      }
      if (!tier && notIndependent === undefined) {
        plan.items.push({ ref, stopLine, decision: { kind: 'blocked', reason: `no review can start at ${short(head)} now: ${why}${unadopted ? `; ${unadopted}` : ''}`, ...waits } });
        return;
      }
      if (!tier && notIndependent !== undefined) notIndependent = { reason: `reviewed at head, not independent; no independent tier reachable (${why})`, ...waits };
    }
    if (notIndependent !== undefined) {
      plan.items.push({ ref, stopLine, decision: { kind: 'blocked', ...notIndependent } });
      return;
    }

    // When the newest loop review sits at an older head — whoever pushed since — or a fix round
    // answered it at this head without changing code, this is a re-review: previous findings are
    // rechecked, and new ones block only in the change since unless high or critical.
    const priorContext = newest && (!markerAt(newest, head) || answeredWithoutCode) && reviewAt >= 0
      ? { reviewBody: reviewSummary(comments[reviewAt]!.body), head: newest.sha, ...(answeredWithoutCode ? { answer: comments[answeredAt]!.body } : {}) }
      : undefined;

    const item: Item = {
      ref,
      stopLine,
      decision: { kind: 'dispatch', detail: `${newest ? `last reviewed at ${short(newest.sha)}` : 'never reviewed'}; author ${family} (${basis})${sizing}${unadopted ? `; ${unadopted}` : ''}` },
    };
    item.act = () => reviewOne(ctx, pr, family, tiers, taskBase, stopLine.workType, stopLine.rung, priorContext);
    plan.items.push(item);
  });

  // A dry run says which tier each review would go to, or why none can.
  if (ctx.options.dryRun) {
    for (const item of plan.items) {
      if (item.decision.kind !== 'dispatch' || recovering.has(item.ref)) continue;
      const pr = pulls.find((p) => `PR #${p.number}` === item.ref)!;
      const { family } = await authorFamily(ctx, pr);
      const taskBase = `loop-review-pr${pr.number}-${short(pr.headRefOid)}`;
      const reachable = await firstReachable(ctx, tiersOf.get(item.ref)!, taskBase);
      item.decision = reachable.tier
        ? { kind: 'dispatch', detail: `${item.decision.detail}; would review on ${tierLabel(reachable.tier)}, independent=${independentOf(reachable.tier, family) ? 'yes' : 'no'}` }
        : { kind: 'blocked', reason: `tier unavailable: ${reachable.reasons.join('; ')}`, causes: reachable.causes, ...reachable.held };
    }
  }
  return plan;
}

/** What to fetch for a pull request's head; it works for a fork's too. */
const headRef = (pr: PullRequest): string => `+refs/pull/${pr.number}/head:refs/remotes/origin/pr/${pr.number}`;

/**
 * The tiers that may review this pull request, independent ones first, each at the effort its size
 * calls for. When the size cannot be read, the ladder's own rows stand.
 */
async function tiersFor(ctx: PassContext, pr: PullRequest, family: Family, fetchFor: (pr: PullRequest) => Promise<void>): Promise<{ tiers: ReviewTier[]; sizing: string }> {
  const tiers = independentFirst(reviewTiersFor(ctx.policy, family), family);
  if (!sizeMatters(ctx.policy, tiers)) return { tiers, sizing: '' };
  try {
    await fetchFor(pr);
    const size = await ctx.repo.changeSize(`origin/${ctx.base}`, pr.headRefOid, sizeLeavesOut(ctx.policy));
    return { tiers: atSize(ctx.policy, tiers, size), sizing: `; changes ${size.lines === Infinity ? 'a binary file and so an unknown number of' : size.lines} lines in ${size.files} files` };
  } catch (err) {
    const why = (err instanceof Error ? err.message : String(err)).split('\n')[0]!;
    ctx.log(`review: PR #${pr.number}: its size could not be read (${why}), so the review ladder's own effort stands`);
    return { tiers, sizing: '; size unreadable' };
  }
}

async function firstReachable(ctx: PassContext, tiers: ReviewTier[], taskBase: string): Promise<{ tier?: ReviewTier; grant?: string; reasons: string[]; causes: BlockCause[]; held: HeldBy }> {
  const reasons: string[] = [];
  const refused: Unavailable[] = [];
  const causes: BlockCause[] = [];
  for (const tier of tiers) {
    const available = await tierAvailability(ctx, 'review', tier, `${taskBase}-t${tier.order}`, [...REVIEW_ACTIONS], 'review-pr');
    if (available.ok) return { tier, reasons, causes, held: {}, ...(available.grant ? { grant: available.grant } : {}) };
    // A grant at its concurrency limit still covers the tier; the review waits for a slot on it.
    if (available.capacity) return { tier, reasons, causes, held: {} };
    refused.push(available);
    reasons.push(`${tierLabel(tier)}: ${available.reason}`);
    causes.push(...available.causes);
  }
  return { reasons, causes, held: heldBy(refused) };
}

interface HeldTier {
  why: string;
  /** False only where the run's dispatcher is alive to end it. */
  person: boolean;
  /** What the pull request waits for, where that is not a person. */
  causes?: BlockCause[];
}

/**
 * Whether this tier spent its permitted attempts at this head or has a run there that may still be
 * going, read from the task's own runs. Never from an authority refusal: a grant whose window is full
 * says only that, and hides that the attempts are gone.
 */
function heldTier(ctx: PassContext, tier: ReviewTier, taskBase: string): HeldTier | undefined {
  const taskId = `${taskBase}-t${tier.order}`;
  const { used, permitted, unconfirmed } = ctx.commands.attempts(tierRequest(ctx, 'review', tier, taskId, [...REVIEW_ACTIONS]));
  if (ctx.commands.inFlight(taskId)) {
    const why = `${tierLabel(tier)} has a run of task ${taskId} still going`;
    return { why, person: false, causes: [{ key: `a review run is still going on ${tier.runtime}`, detail: why, runtime: tier.runtime, wait: { on: 'run', what: `the run of task ${taskId} on ${tier.runtime} to end` } }] };
  }
  const settle = howToSettle(taskId, tier.runtime);
  if (permitted !== undefined && used >= permitted) {
    // Settling that run gives back what it holds, and no attempt.
    return { why: `${tierLabel(tier)} used ${used} of ${permitted} permitted attempts${unconfirmed ? `, one of them on a run still to be settled (${settle})` : ''}`, person: true };
  }
  return unconfirmed ? { why: `${tierLabel(tier)} waits on a run of task ${taskId} nobody has confirmed stopped (${settle})`, person: true } : undefined;
}

type Retained =
  | { kind: 'adopt'; run: RetainedReview; result: ReviewResult }
  | { kind: 'unrecorded'; reason: string }
  | { kind: 'none' };

/** How long after a run ends its review may still reach GitHub, clock differences included. */
const POSTED_WITHIN_MS = 5 * 60_000;

/**
 * Whether this GitHub review is the one a run posted: submitted, by the loop's account, against that
 * head, while the run was going or shortly after. The loop writes as its operator, so a review the
 * operator submits by hand at that head inside that window looks the same.
 */
const postedBy = (run: RetainedReview, login: LoopAccount, head: string) => (r: PullReview): boolean => {
  const at = Date.parse(r.submittedAt ?? ''); // not a number while unsubmitted, which fails both bounds
  return wroteIt(r, login) && r.commitId.toLowerCase() === head
    && at >= Date.parse(run.startedAt) && at <= Date.parse(run.endedAt) + POSTED_WITHIN_MS;
};

/**
 * A completed review run of this exact head and description whose reply reports a result the loop
 * never recorded, with the review it posted present on GitHub. A run whose result was recorded, one of
 * another head or description, one whose reply holds no result line of its own, a same-family run where
 * an independent tier exists, and one whose review GitHub does not show are never adopted.
 */
async function retainedResult(ctx: PassContext, pr: PullRequest, tiers: ReviewTier[], family: Family): Promise<Retained> {
  const head = pr.headRefOid.toLowerCase();
  const independentExists = tiers.some((t) => independentOf(t, family));
  const finished = ctx.commands.retainedReviews(ctx.slug, pr.number, { head, bodyDigest: digestOf(pr.body) }).reverse().flatMap((run) => {
    const result = run.independent === true || !independentExists ? parseReviewResult(run.reply ?? '', run.token) : undefined;
    return result && head.startsWith(result.head) ? [{ run, result }] : [];
  });
  if (finished.length === 0) return { kind: 'none' };
  const said = `run ${finished[0]!.run.runId} finished a review at ${short(head)}, but`;
  let login: LoopAccount;
  let reviews: PullReview[];
  try {
    login = await ctx.viewerLogin();
    reviews = await ctx.store.pullReviews(pr.number);
  } catch (err) {
    return { kind: 'unrecorded', reason: `${said} whether its review is on GitHub could not be read (${err instanceof Error ? err.message : String(err)}), so its result is not recorded` };
  }
  const proven = finished.find(({ run }) => reviews.some(postedBy(run, login, head)));
  return proven
    ? { kind: 'adopt', ...proven }
    : { kind: 'unrecorded', reason: `${said} no review ${login} submitted at that head during the run is on the pull request, so its result is not recorded` };
}

/** Whether the pull request is still open at the head and description a review was given. Asked by number: a branch lookup leaves forks out. */
async function stillAsReviewed(ctx: PassContext, pr: PullRequest, was: { head: string; body: string }): Promise<boolean> {
  const live = await ctx.store.pull(pr.number);
  return live.state === 'OPEN' && live.headRefOid === was.head && live.body === was.body;
}

async function adoptReview(
  ctx: PassContext, pr: PullRequest, planned: { head: string; body: string }, family: Family, run: RetainedReview, review: ReviewResult,
  workType: string, stopLine: number,
): Promise<ActResult> {
  const now = await pullNow(ctx, pr, rung(ctx.policy, 'reviewed').number);
  if ('left' in now) return now.left;
  if (now.live.headRefOid !== planned.head || now.live.body !== planned.body) {
    return { produced: false, summary: 'PR changed before the retained review was recorded', blocked: 'description or head changed; review the current PR in a new pass',
      causes: [stageCause('the pull request changed before its retained review was recorded', run)] };
  }
  return recordResult(ctx, pr, {
    ...planned, family, workType, stopLine, review, text: run.reply!, taskId: run.taskId, runId: run.runId,
    runtime: run.runtime, model: run.model, effort: run.effort, independent: run.independent ?? false,
    tierText: `${run.model}·${run.effort} on ${run.runtime}`, reviewerId: `${run.runtime}:${run.model}:${run.sessionId ?? run.runId}`,
    ...(run.observedModel ? { observedModel: run.observedModel } : {}),
    before: [], how: `recovered from run ${run.runId}'s retained reply, with no new run`,
  });
}

interface Recording {
  /** The head and description the review was given, as they were when it was planned. */
  head: string;
  body: string;
  family: Family;
  workType: string;
  stopLine: number;
  review: ReviewResult;
  text: string;
  taskId: string;
  runId?: string;
  runtime: ReviewTier['runtime'];
  model: string;
  effort: string;
  independent: boolean;
  tierText: string;
  reviewerId: string;
  observedModel?: string;
  /** The tiers passed over before this one ran, as evidence. */
  before: BlockCause[];
  /** How the result reached the loop, for the pass log. */
  how: string;
}

/**
 * Record a review result the loop accepted: check a clean count against open review threads, post
 * the loop's handoff comment and write the scorecard. The pull request must still be at the head and
 * description reviewed.
 */
async function recordResult(ctx: PassContext, pr: PullRequest, r: Recording): Promise<ActResult> {
  const faults: Fault[] = [];
  const { head } = r;
  let findings = r.review.findings;
  if (findings === 0) {
    try {
      findings = await verifiedFindingCount(ctx, pr);
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      return {
        produced: false,
        summary: 'the /review-pr run reported a clean result, but active review threads could not be verified',
        blocked: why,
        causes: [...passedOver(r.before), { key: `active review threads could not be read: ${causeKey(why)}`, detail: `${tierLabel(r)}: ${why}`, runtime: r.runtime }],
        faults,
      };
    }
  }
  if (!await stillAsReviewed(ctx, pr, r)) {
    return { produced: false, summary: 'PR changed during review', blocked: 'description or head changed; the review result was not recorded',
      causes: [...passedOver(r.before), stageCause('the pull request changed while its review ran', r)], faults };
  }
  const reviewer = `${r.model}·${r.effort}`;
  // `/review-pr` owns the substantive GitHub review. This comment is only
  // the loop's durable handoff to fix/merge, carrying its cycle summary and
  // the fields those stages need without masquerading as another review.
  const body = renderReviewComment({
    verdict: { head: short(head), findings, independent: r.independent, reviewer },
    summary: r.text,
    next: reviewNext({
      findings, independent: r.independent, outside: ticketOf(pr) === undefined, draft: pr.isDraft, human: (pr.labels ?? []).includes(HUMAN_LABEL),
      stopLine: r.stopLine, fixRung: rung(ctx.policy, 'clean').number, mergeRung: rung(ctx.policy, 'dev').number,
    }),
    marker: renderReviewMarker({ sha: head, findings, independent: r.independent, reviewer, bodyDigest: digestOf(r.body) }),
    signature: `${reviewer} on ${r.runtime}, ${LOOP_SIGNATURE} in pass ${ctx.passId}`,
  });
  // Not kept for a person when GitHub turns it away: the next pass records the finished run again.
  const commentId = await ctx.store.createComment(pr.number, body, EVERY_PASS);

  // Whatever the table says, what ran is what the scorecard reports; a run whose
  // observed model is not the tier's is a dispatch the table does not carry.
  if (r.observedModel && r.observedModel !== 'unknown' && r.observedModel !== r.model) {
    faults.push({
      stage: 'review', kind: 'breach', subject: `PR #${pr.number}`,
      detail: `the review ran on ${r.observedModel}, which is not the tier the store configuration names`,
      evidence: `dispatched ${r.tierText}; run ${r.runId} observed ${r.observedModel}`,
    });
  }

  const relationship: ReviewerRelationship = r.independent ? 'independent' : 'not-independent';
  ctx.commands.recordReview(r.taskId, {
    author: `${r.family}-family author of PR #${pr.number}`,
    reviewer: { id: r.reviewerId, relationship },
    source: `https://github.com/${ctx.slug}/pull/${pr.number}`,
    head,
    findings: [],
    findingCount: findings,
  });
  ctx.commands.recordLoop(r.taskId, {
    stage: 'review', item: `PR #${pr.number}`, workType: r.workType, stopLine: r.stopLine, head, bodyDigest: digestOf(r.body), independent: r.independent, findings, wrote: `comment ${commentId}`,
  }, r.runId);
  return { produced: true, summary: `/review-pr completed; loop record comment ${commentId}: findings=${findings} on ${r.tierText} — ${r.how}`, faults };
}

async function reviewOne(
  ctx: PassContext, pr: PullRequest, family: Family, tiers: ReviewTier[], taskBase: string, workType: string, stopLine: number,
  priorContext?: { reviewBody: string; head: string; answer?: string },
): Promise<ActResult> {
  const head = pr.headRefOid;
  const body = pr.body;
  const bodyDigest = digestOf(body);
  // Hold a reviewer's slot before any git or GitHub work: a review waiting on a busy grant
  // comes back here each time a run of that grant ends, and that must cost nothing.
  const spent = new Set(tiers.filter((t) => heldTier(ctx, t, taskBase) !== undefined));
  const mayRun = tiers.filter((t) => !spent.has(t) && (independentOf(t, family) || ![...spent].some((s) => independentOf(s, family))));
  const first = await firstReachable(ctx, mayRun, taskBase);
  if (first.tier) holdSlot(ctx, 'review', first.tier, `${taskBase}-t${first.tier.order}`, [...REVIEW_ACTIONS], first.grant);
  const dir = worktreeDir(ctx, `review-${pr.number}`);
  await ctx.repo.fetch([headRef(pr), ctx.base]);
  await ctx.repo.addWorktree(dir, head);
  const faults: Fault[] = [];
  try {
    const unreachable: string[] = [];
    const notReady = new Set<RuntimeId>();
    /** What a later pass could still get past, which is what this item stalls on. */
    const causes: BlockCause[] = [];
    /** The tiers that cannot run this review again by themselves: evidence, since the plan says who moves them. */
    const aside: BlockCause[] = [];
    for (const tier of tiers) {
      const now = await pullNow(ctx, pr, rung(ctx.policy, 'reviewed').number);
      if ('left' in now) return { ...now.left, faults };
      if (now.live.headRefOid !== head || now.live.body !== body) {
        return { produced: false, summary: 'PR changed before review dispatch', blocked: 'description or head changed; review the current PR in a new pass',
          causes: [...passedOver([...aside, ...causes]), stageCause('the pull request changed before its review started', tier)], faults };
      }
      const spent = heldTier(ctx, tier, taskBase);
      if (spent) {
        unreachable.push(spent.why);
        aside.push({ key: `no further run on ${tier.runtime}`, detail: spent.why, runtime: tier.runtime });
        causes.push(...(spent.causes ?? []));
        continue;
      }
      const independent = independentOf(tier, family);
      const held = independent ? [] : tiers.filter((t) => independentOf(t, family) && heldTier(ctx, t, taskBase) !== undefined);
      if (held.length > 0) {
        return {
          produced: false,
          summary: `no independent tier could run, and the author's own family may not stand in for ${held.map(tierLabel).join(', ')}, which already ran this review or may still be running it`,
          blocked: `tier unavailable: ${unreachable.join('; ')}`,
          causes, ...(notReady.size > 0 ? { heldBy: [...notReady] } : {}),
          faults,
        };
      }
      const taskId = `${taskBase}-t${tier.order}`;
      const out = outputPath(ctx, taskId);
      const token = newResultToken();
      const result = await runModel(ctx, {
        outputPath: out, loop: { stage: 'review', item: `PR #${pr.number}`, workType, stopLine, head, bodyDigest, independent, resultToken: token },
        stage: 'review', template: 'review', tier, taskId, cwd: dir, actions: [...REVIEW_ACTIONS], entry: 'review-pr', timeoutMs: REVIEW_TIMEOUT_MS,
        prompt: reviewPrompt({ repo: ctx.slug, pr: { number: pr.number, title: pr.title, body: pr.body, base: ctx.base }, head, resultToken: token,
          ...(priorContext ? { previousReviewBody: priorContext.reviewBody, previousHead: priorContext.head } : {}),
          ...(priorContext?.answer ? { fixAnswer: priorContext.answer } : {}) }),
      });
      const text = result.outcome.kind === 'completed' ? readOutput(out, result) : undefined;
      if (!text) {
        // A tier that could not start — no authority, not ready, admission or a
        // usage limit refused it — was unreachable, and the ladder steps down. A
        // tier that ran and failed was reachable: stepping down to the author's
        // family then would be exactly the review the store configuration forbids.
        unreachable.push(`${tierLabel(tier)}: ${whyNot(result)}`);
        const why = noResult('review', tier, result).causes;
        if (neverStarted(result)) {
          causes.push(...why);
          for (const runtime of result.heldBy ?? []) notReady.add(runtime);
          continue;
        }
        return {
          produced: false, summary: `the review on ${tierLabel(tier)} ran and produced nothing`, blocked: `review failed: ${whyNot(result)}`,
          causes: [...passedOver([...aside, ...causes]), ...why], faults,
        };
      }
      // The run finished, so what it left is the cause; the tiers before it that could not start stay in the evidence.
      const unusable = (key: string): BlockCause[] => [...passedOver([...aside, ...causes]), stageCause(key, tier)];

      const review = parseReviewResult(text, token);
      if (!review) {
        const quoted = parseReviewResult(text) !== undefined;
        return {
          produced: false,
          summary: quoted
            ? 'the /review-pr run\'s reply holds a REVIEW_RESULT line, but none with this run\'s own token; a line it quoted is not its result'
            : 'the /review-pr run finished without a REVIEW_RESULT line',
          blocked: 'the review reply must carry a REVIEW_RESULT line with the run\'s own token',
          causes: unusable(quoted ? 'the review run quoted a REVIEW_RESULT line and gave none of its own' : 'the review run finished without a REVIEW_RESULT line'),
          faults,
        };
      }
      if (!head.toLowerCase().startsWith(review.head)) {
        return {
          produced: false,
          summary: `the /review-pr result names ${short(review.head)}, not the checked-out head ${short(head)}`,
          blocked: 'review output names a different head; the result was not recorded',
          causes: unusable('the review result names a different head'),
          faults,
        };
      }
      const fellBack = independent ? '' : `not independent; every independent tier was unreachable (${unreachable.join('; ')})`;
      return recordResult(ctx, pr, {
        head, body, family, workType, stopLine, review, text, taskId, ...(result.run?.id ? { runId: result.run.id } : {}),
        runtime: tier.runtime, model: tier.model, effort: tier.effort, independent,
        tierText: `${tierLabel(tier)} (${tier.line})`, reviewerId: `${tier.runtime}:${tier.model}:${result.run?.sessionId ?? result.run?.id ?? taskId}`,
        ...(result.run?.settings.observed.model ? { observedModel: result.run.settings.observed.model } : {}),
        before: [...aside, ...causes],
        how: fellBack || 'from this pass\'s run',
      });
    }
    return { produced: false, summary: 'no tier produced a review', blocked: `tier unavailable: ${unreachable.join('; ')}`, causes, ...(notReady.size > 0 ? { heldBy: [...notReady] } : {}), faults };
  } finally {
    await ctx.repo.removeWorktree(dir);
  }
}
