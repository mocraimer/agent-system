import { HUMAN_LABEL, STATUS_READY, STATUS_SKIPPED } from './labels.js';
import type { StatusLabel } from './labels.js';
import type { Issue, PullRequest } from './github.js';
import { ticketOf } from './markers.js';
import { resolveStopLine } from './policy.js';
import type { ActResult, PassContext } from './types.js';

/*
 * What a stage planned may start an hour later: an item waits for a slot, and for a grant that is
 * busy. A person can withdraw it meanwhile. So each stage reads its ticket or pull request again
 * once the item has its slot, right before it starts a run or writes anything, and starts nothing
 * on one that changed. Nothing is judged anew here: the next pass plans it as it is now.
 * docs/adr/20261221-runs-dispatch-concurrently.md
 */

/** The result of an item that is not started because of what a person did to its ticket or pull request. */
export const withdrawn = (why: string, owner?: StatusLabel): ActResult =>
  ({ produced: false, decided: true, summary: `not started: ${why} since it was planned; the next pass looks again`, ...(owner ? { owner } : {}) });

/** The result of an item that is not started because GitHub did not say whether it still stands. */
export const notRead = (what: string, err?: unknown): ActResult => ({
  produced: false, unread: true,
  summary: `not started: ${what} could not be read again${err === undefined ? '' : ` (${err instanceof Error ? err.message : String(err)})`}; the next pass asks again`,
});

/**
 * Why a planned ticket is not started, or undefined when it is as it was planned. Its state, labels,
 * assignees and text decide every stage's plan, so any change to one leaves it to the next pass.
 *
 * Only for a ticket the loop does not label itself in the same pass, or it would stop its own work in
 * every pass. Shape is the only stage that labels tickets. It passes over one with `auto`, which every
 * sweep has, and never sees one whose work merged. It can label a ticket an assessment wants closed:
 * that close waits for the next pass, and shape labels no ticket again unless a person takes the label off.
 */
export async function ticketChanged(ctx: PassContext, planned: Issue): Promise<ActResult | undefined> {
  const now = await ctx.store.issue(planned.number).catch(() => undefined);
  if (!now) return notRead(`#${planned.number}`);
  const changes = changesTo(planned, now);
  return changes.length > 0 ? withdrawn(`#${planned.number} ${changes.join(', ')}`) : undefined;
}

/** What changed on a ticket, in words. */
function changesTo(planned: Issue, now: Issue): string[] {
  if (now.state.toUpperCase() !== 'OPEN') return ['was closed'];
  const added = (was: readonly string[], is: readonly string[]): string[] => is.filter((x) => !was.includes(x));
  const named = (labels: string[]): string => labels.map((l) => `\`${l}\``).join(', ');
  const on = added(planned.labels, now.labels);
  const off = added(now.labels, planned.labels);
  const to = added(planned.assignees, now.assignees);
  return [
    ...(on.length > 0 ? [`got ${named(on)}`] : []),
    ...(off.length > 0 ? [`lost ${named(off)}`] : []),
    ...(to.length > 0 ? [`was assigned to ${to.join(', ')}`] : []),
    ...(now.title !== planned.title || now.body !== planned.body ? ['had its text changed'] : []),
  ];
}

/**
 * The pull request as it is now, or why no stage at this rung may act on it any more: it is closed, a
 * draft, against another base, under `HUMAN`, or its ticket's stop-line ends below the rung. Whether
 * its head and description are still the planned ones is the caller's to say.
 */
export async function pullNow(ctx: PassContext, pr: PullRequest, stageRung: number): Promise<{ live: PullRequest } | { left: ActResult }> {
  const what = `PR #${pr.number}`;
  let live: PullRequest;
  try {
    live = await ctx.store.pull(pr.number);
  } catch (err) {
    return { left: notRead(what, err) };
  }
  if (live.state !== 'OPEN') return { left: withdrawn(`${what} was closed`) };
  if (live.isDraft) return { left: withdrawn(`${what} became a draft`, STATUS_SKIPPED) };
  if (live.baseRefName !== pr.baseRefName) return { left: withdrawn(`${what} was moved to ${live.baseRefName}`) };
  const number = ticketOf(pr);
  const ticket = number === undefined ? undefined : await ctx.store.issue(number).catch(() => undefined);
  // The branch can name a ticket that does not exist; one the plan did read must be read again.
  if (number !== undefined && !ticket && (ctx.issues.some((i) => i.number === number) || await ctx.issue(number))) return { left: notRead(`#${number}`) };
  if ([...(live.labels ?? []), ...(ticket?.labels ?? [])].includes(HUMAN_LABEL)) return { left: withdrawn(`${what} or its ticket got \`${HUMAN_LABEL}\``, STATUS_SKIPPED) };
  const stopLine = resolveStopLine(ctx.policy, ticket?.labels ?? []);
  if (stopLine.rung < stageRung) return { left: withdrawn(`the stop-line of ${what} came down to ${stopLine.rung}, below this stage (${stageRung}),`, STATUS_READY) };
  return { live };
}
