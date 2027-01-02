import { markerAt, newestReview, reviewMatchesBody } from '../loop/markers.js';
import type { LoopText, ReviewMarker } from '../loop/markers.js';
import type { Comment } from '../loop/github.js';
import type { LoopPolicy } from '../loop/policy.js';
import { resolveStopLine } from '../loop/policy.js';
import { STAGES } from '../loop/types.js';
import type { StageName } from '../loop/types.js';
import type { ItemMarks } from './live.js';
import type { PullFact } from './snapshot.js';

/** What a placement says about an item besides where it is: its marks, its stop-line, and the same facts as words. */

/** The rung each stage moves work to, by the store configuration's own numbers. */
export const rungOf = (policy: LoopPolicy, stage: StageName): number | undefined =>
  policy.rungs.find((r) => r.name === STAGES.find((s) => s.name === stage)!.rung)?.number;

/** The furthest stage a stop-line lets the loop do. */
export function lastStage(policy: LoopPolicy, stop: number): StageName | undefined {
  return [...STAGES].reverse().find((s) => (rungOf(policy, s.name) ?? Infinity) <= stop)?.name;
}

export const stopStage = (policy: LoopPolicy, labels: readonly string[]): StageName | undefined =>
  lastStage(policy, resolveStopLine(policy, labels).rung);

const CHECKS: Record<PullFact['checks'], NonNullable<ItemMarks['checks']>> = { success: 'passing', failure: 'failing', pending: 'running', none: 'none' };

/**
 * A pull request's marks. The review's are given only while it covers this head and description,
 * as the board requires of it: a clean mark over code nobody read would mislead.
 */
export function pullMarks(pr: PullFact, comments: ReadonlyArray<LoopText<Comment>>, rounds?: { used: number; allowed: number }): ItemMarks {
  const review = newestReview(comments);
  const covers = review && markerAt(review, pr.headRefOid) && reviewMatchesBody(review, pr.body ?? '', true);
  return {
    ...(covers ? {
      findings: review.findings,
      ...(review.stated ? { independent: review.independent } : {}),
      ...(review.reviewer ? { reviewer: review.reviewer } : {}),
    } : {}),
    ...(rounds ? { rounds } : {}),
    checks: CHECKS[pr.checks],
  };
}

export function reviewWords(review: ReviewMarker): string {
  const by = !review.stated ? 'reviewer\'s family not recorded'
    : review.independent ? 'reviewed by the other family' : 'reviewed, but not by the other family';
  return `${review.findings} finding${review.findings === 1 ? '' : 's'}, ${by}, at ${review.sha.slice(0, 8)}`;
}
