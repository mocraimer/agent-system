import { createHash, randomUUID } from 'node:crypto';
import {
  chooseOption, eachPull, HUMAN_LABEL, modelTrailer, noOption, noResult, optionsLabel, outputPath, previewDispatch, readOutput, runModel, short, stopLineOfPull, ticketOf, tierRequest, waitsOnRun, whyNot, worktreeDir,
} from '../context.js';
import type { ChoiceRequest } from '../context.js';
import { closeWorktree, CommitsHeld, earlierWork, lostRunAt, openWorktree } from '../kept-work.js';
import { passedOver, stageCause } from '../causes.js';
import type { BlockCause } from '../causes.js';
import {
  findingsAcceptedAt, fixRounds, LOOP_SIGNATURE, loopComment, loopTexts, markerAt, newestReview, operatorComment, parseFixMarkers, unconsumedInstruction,
  parseReviewMarkers,
  renderAppliedMarker, renderFixMarker, reviewMatchesBody, saysNothing, writtenByLoop,
} from '../markers.js';
import { grantStanding, UNREAD, unreadFault } from '../grant.js';
import { numericLimit, rung, stageOptions } from '../policy.js';
import { fixPrompt } from '../prompts.js';
import { tallyFindings } from '../../console/verdicts.js';
import type { Comment, PullRequest } from '../github.js';
import type { LoopAccount } from '../markers.js';
import { reviewSummary } from '../review-comment.js';
import { notRead, pullNow, withdrawn } from '../still-stands.js';
import type { ActResult, Item, OperatorAsk, PassContext, StagePlan } from '../types.js';
import { ACCEPT_FINDINGS_LABEL, APPLY_COMMENT_LABEL, AUTO_LABEL, onPull, STATUS_NEEDS_HUMAN, STATUS_READY, STATUS_SKIPPED } from '../labels.js';
import type { StatusLabel } from '../labels.js';

const FIX_ACTIONS = ['author-changes', 'push-branch'] as const;

/**
 * Rung 4: a pull request the loop opened, whose review at its current head has
 * findings, gets one fix run that pushes to the pull request's branch. The next
 * pass reviews the new head. The cycle ends at a clean review, at the store's
 * round cap, or when a fix run leaves the head where it was.
 */
export async function planFix(ctx: PassContext): Promise<StagePlan> {
  const stageRung = rung(ctx.policy, 'clean');
  const plan: StagePlan = { stage: 'fix', rung: stageRung, items: [], notes: [], faults: [] };
  const cap = numericLimit(ctx.policy, 'fix rounds per pull request');

  // Drafts, and pull requests against another base that a person has labelled, are
  // kept in and skipped by name below. Dropping either in the filter would answer
  // an operator's label with silence.
  // Only `apply-comment`, which is this stage's to carry out. `accept-findings`
  // is pinned before any stage runs and is not filtered by base, so a pull
  // request against another base has already been answered by the time this runs
  // — telling its operator the label was not acted on would be untrue.
  const labelled = (p: { labels?: string[] }): boolean => (p.labels ?? []).includes(APPLY_COMMENT_LABEL);
  const pulls = ctx.pulls
    .filter((p) => p.baseRefName === ctx.base || labelled(p))
    .sort((a, b) => a.number - b.number);
  await eachPull(plan, pulls, async (pr) => {
    if (pr.baseRefName !== ctx.base) {
      plan.items.push({
        ref: `PR #${pr.number}`,
        ask: { label: APPLY_COMMENT_LABEL, final: true },
        decision: {
          kind: 'skip',
          reason: `targets ${pr.baseRefName}; this loop works ${ctx.base}, so your label is not one it can act on here`,
          owner: STATUS_SKIPPED,
        },
      });
      return;
    }
    const comments = await ctx.comments(pr.number);
    const account = await ctx.viewerLogin();
    const own = loopTexts(comments, account);
    const newest = newestReview(own);
    const reviewComment = [...own].reverse().find((c) => parseReviewMarkers(c).length > 0);
    const head = pr.headRefOid;
    const attested = ctx.commands.attestedDescription(ctx.slug, pr.number, head);

    // An operator who labels a pull request `apply-comment` has written what they
    // want done, which is a reason to fix it whatever the review says — including
    // on a pull request no review has findings for, or none at this head.
    const asked = (pr.labels ?? []).includes(APPLY_COMMENT_LABEL);
    // On a pull request the loop did not open, its author is who fixes it. The one exception is the
    // author asking: whoever applied the label and wrote the comment must be that author, because
    // the comment goes to a model that pushes to their branch.
    const outside = ticketOf(pr) === undefined;
    if (asked && outside) {
      const refusal = await outsideRefusal(ctx, pr);
      if (refusal) {
        plan.items.push({
          ref: `PR #${pr.number}`,
          stopLine: await stopLineOfPull(ctx, pr),
          ask: { label: APPLY_COMMENT_LABEL, final: refusal.final },
          decision: { kind: 'skip', reason: refusal.reason, owner: STATUS_SKIPPED },
        });
        return;
      }
    }
    // Whose comment instructs: on a pull request the loop did not open, its author's (checked above);
    // on one it opened, whoever applied the label, since only an account with label rights can.
    const applier = asked && !outside ? await labelApplier(ctx, pr) : undefined;
    const by = applier ?? (outside ? pr.author : account);
    const instruction = asked ? unconsumedInstruction(comments, own, by, account) : undefined;
    // The label is on, but there is nothing it carries out. Say so, naming whose comments count: the
    // label stays, and silence here reads exactly like a loop that has not run.
    const nothing = asked && !instruction ? whyNothing(comments, by, { outside, unnamed: applier === undefined }, account) : undefined;
    const ask = (): OperatorAsk => ({ ...asking(instruction), ...(nothing ? { declined: nothing } : {}) });
    // A person who accepted the findings standing at this head has answered them;
    // the fix stage has nothing left to do about them.
    const accepted = findingsAcceptedAt(own, head);
    const acceptancePending = (pr.labels ?? []).includes(ACCEPT_FINDINGS_LABEL) && !accepted;
    const reviewed = Boolean(newest) && markerAt(newest, head) && newest!.findings > 0 && !accepted;
    const nothingWaiting = async (): Promise<void> => {
      plan.items.push({
        ref: `PR #${pr.number}`,
        stopLine: await stopLineOfPull(ctx, pr),
        ask: ask(),
        decision: { kind: 'skip', reason: nothing!, owner: STATUS_SKIPPED },
      });
    };
    // A pull request the loop did not open is answered this way even when a review is stale or has
    // findings, since its author fixes those and the label is what was asked about.
    if (!instruction && asked && outside) { await nothingWaiting(); return; }
    if (!instruction && newest && markerAt(newest, head) && !reviewMatchesBody(newest, pr.body, true)) {
      plan.items.push({
        ref: `PR #${pr.number}`, stopLine: await stopLineOfPull(ctx, pr), ...(asked ? { ask: ask() } : {}),
        decision: { kind: 'skip', reason: 'the review does not cover the current PR description; re-review before fixing', owner: STATUS_NEEDS_HUMAN },
      });
      return;
    }
    if (!instruction && asked && !reviewed) { await nothingWaiting(); return; }
    if (acceptancePending && !instruction) {
      plan.items.push({
        ref: `PR #${pr.number}`, ...(asked ? { ask: ask() } : {}),
        decision: { kind: 'skip', reason: 'accept-findings instruction awaits a marker pinned to the current head; no fix is sent', owner: STATUS_SKIPPED },
      });
      return;
    }
    if (!instruction && !reviewed) return;

    const ref = `PR #${pr.number}`;
    const stopLine = await stopLineOfPull(ctx, pr);
    const skip = (reason: string, owner?: StatusLabel): void => {
      plan.items.push({
        ref, stopLine, ...(asked ? { ask: ask() } : {}),
        decision: { kind: 'skip', reason, ...(owner ? { owner } : {}) },
      });
    };
    if (pr.isDraft) { skip('this pull request is a draft; the loop leaves drafts alone, so mark it ready for review', STATUS_SKIPPED); return; }
    if (stopLine.labels.includes(HUMAN_LABEL)) { skip('carries HUMAN — not store-defined, left for the operator', STATUS_SKIPPED); return; }
    if (outside && !instruction) { skip(`${describe(newest, instruction)}; not a pull request the loop opened — its author fixes it`, STATUS_SKIPPED); return; }
    if (stopLine.rung < stageRung.number) { skip(`stop-line ${stopLine.rung} below this stage (${stageRung.number})`, STATUS_READY); return; }

    const rounds = fixRounds(own);
    const roundCount = Math.max(rounds.length, attested?.round ?? 0);
    const last = rounds[rounds.length - 1];
    // Both guards below stop the loop looping on its own output. An operator
    // comment is new information from outside the loop, so neither applies to it —
    // and without this the label would do nothing on exactly the pull requests it
    // is for, the ones already given up on.
    if (!instruction) {
      if (last && head.toLowerCase().startsWith(last.from.toLowerCase()) && last.from === last.to && (attested?.round ?? 0) <= last.round) {
        // A round that answered without code is followed by a re-review of the same
        // head. Until that runs there is nothing to judge; once it has, findings still
        // standing mean the answer did not settle them, and looping would not either.
        const answeredAt = own.findLastIndex((c) => parseFixMarkers(c).some((m) => m.round === last.round));
        const reviewedAt = own.findLastIndex((c) => parseReviewMarkers(c).length > 0);
        if (answeredAt > reviewedAt) { skip(`round ${last.round} answered at ${short(head)} without a code change; waiting for its re-review`); return; }
        skip(`no progress: round ${last.round} left the head at ${short(head)} and the re-review still has findings=${newest?.findings ?? 0}; left for a person`, STATUS_NEEDS_HUMAN);
        return;
      }
      if (roundCount >= cap) {
        skip(`round cap reached (${roundCount}/${cap}); left for a person`, STATUS_NEEDS_HUMAN);
        return;
      }
    }

    const round = roundCount + 1;
    // An operator instruction replaces the review body: they have read the
    // findings and said what they want instead.
    const brief = instruction
      ? `A person reviewing this pull request asked for the following. Do what it asks.\n\n${instruction.body}`
      : reviewSummary(reviewComment!.body);
    const ticketNumber = ticketOf(pr);
    const ticket = ticketNumber === undefined ? {} : await grantedScope(ctx, plan, ticketNumber);
    // The person's own comment says what to do, so it is carried out without the ticket's text.
    if (ticket.unread && !instruction) (plan.unread ??= []).push(ref);
    const taskId = `loop-fix-pr${pr.number}-${short(head)}`;
    const lost = ctx.commands.lostRun(taskId) ? taskId : lostRunAt(ctx, ['fix'], ref);
    if (ticket.refusal && !instruction) {
      skip(`ticket #${ticketNumber}: ${lost ? `${waitsOnRun(lost)}; ` : ''}${ticket.refusal.reason}`, ticket.refusal.owner);
      return;
    }
    if (lost) { skip(waitsOnRun(lost), STATUS_NEEDS_HUMAN); return; }
    // Said while planning: a dispatch that can only be refused would call the pull request `working` on every pass.
    const spent = stageOptions(ctx.policy, 'fix').map((tier) => ctx.commands.attempts(tierRequest(ctx, 'fix', tier, taskId, [...FIX_ACTIONS])));
    if (spent.length > 0 && spent.every(({ used, permitted }) => permitted !== undefined && used >= permitted) && !ctx.commands.inFlight(taskId)) {
      skip(`fix attempts used up at ${short(head)} (${spent[0]!.used} of ${spent[0]!.permitted})${earlierWork(ctx, taskId) === undefined ? '' : `; what they changed was not pushed, and is kept with a run \`agentsys status --task ${taskId}\` lists: worktree.json in its evidence folder says where`}`, STATUS_NEEDS_HUMAN);
      return;
    }
    const scope = ticket.scope;
    const request: ChoiceRequest = { stage: 'fix', subject: ref, taskId, actions: [...FIX_ACTIONS] };
    const attemptTrailer = `Agent-System-Fix-Attempt: ${randomUUID()}`;
    const item: Item = {
      ref,
      stopLine,
      ...(asked ? { ask: ask() } : {}),
      decision: { kind: 'dispatch', detail: `${describe(newest, instruction)} at ${short(head)}; round ${round}/${cap} on ${optionsLabel(stageOptions(ctx.policy, 'fix'))}` },
      act: async () => {
        const picked = await chooseOption(ctx, request);
        if (!picked.tier) return noOption(picked);
        const tier = picked.tier;
        const dir = worktreeDir(ctx, `fix-${pr.number}`);
        await ctx.repo.fetch([`+refs/heads/${pr.headRefName}:refs/remotes/origin/${pr.headRefName}`]);
        try {
          const checkedOut = await ctx.repo.revParse(`origin/${pr.headRefName}`);
          if (checkedOut !== head) return { produced: false, summary: `the branch moved to ${short(checkedOut)} since the review; the next pass reviews it` };
          const now = await pullNow(ctx, pr, stageRung.number);
          if ('left' in now) return now.left;
          const current = now.live;
          if (current.headRefOid !== head) return { produced: false, summary: 'The PR changed before the fix started; read it again before dispatching.' };
          if (!instruction && !reviewMatchesBody(newest, current.body, true)) {
            return { produced: false, summary: 'The PR description changed since the review; re-review before fixing.' };
          }
          const answered = await answeredSince(ctx, current, instruction);
          if (answered) return answered;
          const granted = ticketNumber === undefined ? {} : await grantedScope(ctx, plan, ticketNumber);
          // An instruction needs no grant, but a run that was to get the ticket's text does not start without it.
          if (granted.unread && (!instruction || scope !== undefined)) return notRead(`the grant of #${ticketNumber}`);
          if (!instruction && (granted.refusal || granted.scope !== scope)) return withdrawn(`the grant of #${ticketNumber} stopped covering it${granted.refusal ? ` (${granted.refusal.reason})` : ''}`);
          // After every check: work an earlier run left is not touched for a fix that does not start.
          try {
            await openWorktree(ctx, dir, `origin/${pr.headRefName}`, pr.headRefName);
          } catch (err) {
            if (!(err instanceof CommitsHeld)) throw err;
            return { produced: false, decided: true, owner: STATUS_NEEDS_HUMAN, summary: err.message };
          }
          const descriptionBeforeDigest = createHash('sha256').update(current.body).digest('hex');
          const out = outputPath(ctx, taskId);
          const earlier = earlierWork(ctx, taskId);
          const result = await runModel(ctx, {
            outputPath: out, loop: { stage: 'fix', item: ref, workType: stopLine.workType, stopLine: stopLine.rung, head, round, descriptionBeforeDigest,
              fixBranch: pr.headRefName, fixBase: ctx.base,
              ...(reviewComment ? { reviewCommentAtDispatch: reviewComment.id } : {}) },
            stage: 'fix', template: 'fix', tier, taskId, cwd: dir, actions: ['author-changes', 'push-branch'], timeoutMs: 3_600_000,
            prompt: fixPrompt({
              repo: ctx.slug, pr: { number: pr.number, branch: pr.headRefName, base: ctx.base }, head,
              review: brief, outputPath: out, commitTrailer: `${modelTrailer(tier, 'fix')}\n${attemptTrailer}`,
              ...(granted.scope !== undefined ? { scope: granted.scope } : {}), ...(earlier !== undefined ? { earlier } : {}),
            }),
          });
          // A run that did not finish leaves no comment: a half-posted reply would
          // read as a round that happened.
          if (result.outcome.kind !== 'completed') {
            return { produced: false, summary: `fix run did not finish: ${whyNot(result)}`, ...noResult('fix', tier, result, picked) };
          }
          const kept = result.kept!;
          const newHead = await ctx.store.branchHead(pr.headRefName);
          const unproven = (key: string, next: string): { blocked: string; causes: BlockCause[] } =>
            ({ blocked: next, causes: [...passedOver(picked.causes), stageCause(key, tier, next)] });
          const reply = readOutput(out, result);
          const localHead = await ctx.repo.revParse('HEAD', dir);
          const unpushed = newHead === head;
          if (unpushed) {
            // A run that pushed nothing can still have answered the findings, with
            // evidence rather than code. An answer judges them in the form the fix prompt
            // asks for; a reply that only says what it did, or what it is waiting on, is
            // not one. The reply is this run's own output, so the loop posts and credits
            // it; a description edit the run may have made is not credited, since a
            // person could have made the same edit during the run.
            const tally = reply ? tallyFindings(reply) : undefined;
            const judged = tally ? tally.accepted + tally.rejected + tally.outOfScope : 0;
            const answers = judged >= Math.max(1, instruction ? 1 : (newest?.findings ?? 1));
            if (!answers) {
              return {
                produced: false,
                summary: `Runtime completed with no pushed head${reply ? ', and its reply does not judge the findings' : ' and no reply'}; PR description edits cannot be attributed to this run. Attempted output retained at ${result.run?.outputPath ?? out} and remains unverified.${kept.said}`,
                ...unproven(`the fix run pushed nothing and ${reply ? 'its reply does not judge the findings' : 'left no reply'}`, 'Inspect the retained output and pending checks before retrying.'),
              };
            }
            if (localHead.toLowerCase() !== head.toLowerCase()) {
              return {
                produced: false,
                summary: `Runtime completed without pushing, but its local HEAD is ${short(localHead)}, not ${short(head)}. Attempted output retained at ${result.run?.outputPath ?? out} and remains unverified.${kept.said}`,
                ...unproven('the fix run left a commit it did not push', 'Inspect the retained output and the unpushed commit before retrying.'),
              };
            }
            // Work that stopped short of a commit is not an answer, whatever its reply judges. What a
            // check wrote into the tree looks the same as a new source file, so nothing here guesses:
            // the fix prompt has a run that answers without code leave the checkout as it found it.
            if (kept.changed !== false) {
              const left = kept.changed ? 'left changes it did not push' : 'left work that could not all be read';
              return {
                produced: false,
                summary: `Runtime completed without pushing, and ${left}, so its reply is not posted as an answer and stays with the run.${kept.said}`,
                ...unproven(`the fix run ${left}`, 'Inspect the retained output and the changes it left before retrying.'),
              };
            }
          } else {
            if (!reply) return { produced: false, summary: 'The fix left no finished reply; its artifact needs inspection.', ...unproven('the fix run pushed and left no reply', 'Inspect the changed PR and retained run evidence.') };
            if (localHead.toLowerCase() !== newHead.toLowerCase()) {
              return { produced: false, summary: `The branch moved to ${short(newHead)}, but this worker's local HEAD is ${short(localHead)}. Output remains unverified.${kept.said}`,
                ...unproven('the branch moved to a commit that is not the fix run\'s', 'Inspect the intervening push and retained attempt before attributing the changed head.') };
            }
            const commits = await ctx.store.pullCommits(pr.number);
            const pushed = commits.at(-1);
            if (!pushed || pushed.oid.toLowerCase() !== newHead.toLowerCase() || !pushed.message.split('\n').includes(attemptTrailer)) {
              return { produced: false, summary: `The branch moved to ${short(newHead)}, but its last commit does not carry this fix attempt's trailer. Output remains unverified.`,
                ...unproven('the last commit pushed does not carry the fix run\'s trailer', 'Inspect the branch and retained attempt before attributing the changed head.') };
            }
          }
          const commentId = await ctx.store.createComment(pr.number, loopComment({
            text: reply!,
            closing: [renderFixMarker({ round, from: head, to: newHead }), ...(instruction ? [renderAppliedMarker({ comment: instruction.id, head })] : [])],
            signature: `fix round ${round}/${cap}${unpushed ? ', answered without a code change' : ''}, ${LOOP_SIGNATURE} in pass ${ctx.passId}`,
          }));
          // Taken back once carried out, so the label is a single instruction
          // rather than a standing one the next pass would obey again.
          // Left on, it does no harm: the reply says which comment it carried out.
          if (instruction) {
            await ctx.store.removeLabel(onPull(pr.number), APPLY_COMMENT_LABEL).catch((err: unknown) => {
              ctx.log(`fix: PR #${pr.number} ${APPLY_COMMENT_LABEL} not taken back: ${err instanceof Error ? err.message : String(err)}`);
            });
          }
          if (newHead !== head) {
            ctx.commands.recordRepair(taskId, { trigger: 'review-finding', detail: `round ${round}: ${describe(newest, instruction)} at ${short(head)}`, head: newHead });
          }
          ctx.commands.recordLoop(taskId, {
            stage: 'fix', item: ref, workType: stopLine.workType, stopLine: stopLine.rung, head: newHead, round, wrote: `comment ${commentId}`,
          });
          return { produced: true, summary: unpushed
            ? `round ${round}: answered at ${short(head)} without a code change, reply comment ${commentId}; the next pass re-reviews this head`
            : `round ${round}: ${short(head)} → ${short(newHead)}, reply comment ${commentId}; the next pass reviews the new head` };
        } finally {
          await closeWorktree(ctx, dir);
        }
      },
    };
    await previewDispatch(ctx, item, request);
    plan.items.push(item);
  });
  return plan;
}

/** What a person said about the findings while the fix waited for its turn: they accepted them, or took back or rewrote what they had asked for. */
async function answeredSince(ctx: PassContext, now: PullRequest, instruction: { id: number; body: string } | undefined): Promise<ActResult | undefined> {
  const labels = now.labels ?? [];
  const what = `PR #${now.number}`;
  if (!instruction) return labels.includes(ACCEPT_FINDINGS_LABEL) ? withdrawn(`${what} got \`${ACCEPT_FINDINGS_LABEL}\``) : undefined;
  if (!labels.includes(APPLY_COMMENT_LABEL)) return withdrawn(`${what} lost \`${APPLY_COMMENT_LABEL}\``);
  try {
    const comment = (await ctx.store.comments(now.number)).find((c) => c.id === instruction.id);
    return comment?.body === instruction.body ? undefined : withdrawn(`the comment that asked for the fix of ${what} was changed or deleted`);
  } catch (err) {
    return notRead(`the comments of ${what}`, err);
  }
}

/**
 * The ticket's accepted scope: its title and body as granted. A fix writes code from it, so it is that
 * text or none. The shape proposal is left out: it can say what the granted text does not, its fingerprint
 * does not cover the title, and it can be written or edited after the grant. A ticket labelled `auto`
 * whose text changed since refuses the fix; one nobody labelled has no granted text, and is fixed without.
 */
async function grantedScope(ctx: PassContext, plan: StagePlan, ticket: number): Promise<{ scope?: string; unread?: true; refusal?: { reason: string; owner?: StatusLabel } }> {
  let text;
  try {
    text = await ctx.store.ticketText(ticket);
  } catch (err) {
    const fault = unreadFault(err);
    if (!plan.faults.some((f) => f.subject === fault.subject)) plan.faults.push(fault);
    return { unread: true, refusal: { reason: UNREAD } };
  }
  if (!text) return {};
  const standing = grantStanding(text, await ctx.viewerLogin());
  if (!standing.ok) return text.labels.includes(AUTO_LABEL) ? { refusal: { reason: standing.reason, owner: STATUS_NEEDS_HUMAN } } : {};
  return { scope: `${text.title}\n\n${text.body}` };
}

/**
 * Who applied `apply-comment` to a pull request the loop opened: the account whose comment is the
 * instruction. Undefined where that cannot be read, and then the operator's counts, who posts as the
 * loop's account, so a comment from anyone else never becomes an instruction by default.
 */
async function labelApplier(ctx: PassContext, pr: PullRequest): Promise<string | undefined> {
  try {
    return await ctx.store.labelActor(pr.number, APPLY_COMMENT_LABEL);
  } catch (err) {
    ctx.log(`fix: PR #${pr.number} apply-comment: could not read who applied the label, so only the operator's comments count: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}

/**
 * Why the loop will not act on an `apply-comment` label on a pull request it did not open, or
 * undefined when the label was applied by that pull request's author.
 *
 * Fails closed: a label whose applier cannot be read is not acted on, though the reason can pass.
 */
async function outsideRefusal(ctx: PassContext, pr: PullRequest): Promise<{ reason: string; final: boolean } | undefined> {
  // The loop fixes by pushing to a branch of this repository, and a fork's branch is not one.
  if (!pr.sameRepo) return { reason: 'apply-comment: this pull request\'s branch is in a fork, and the loop pushes only to branches of this repository, so its author makes the change', final: true };
  let actor: string | undefined;
  try {
    actor = await ctx.store.labelActor(pr.number, APPLY_COMMENT_LABEL);
  } catch (err) {
    // The error text stays out of the reason: it varies pass to pass, and the reason is what the answer is keyed on.
    ctx.log(`fix: PR #${pr.number} apply-comment: could not read who applied the label: ${err instanceof Error ? err.message : String(err)}`);
    return {
      reason: 'apply-comment: the loop could not read who applied the label, '
        + 'and on a pull request it did not open it acts only when the pull request\'s author applied it',
      final: false,
    };
  }
  if (actor === undefined) {
    return { reason: 'apply-comment: the loop could not find who applied the label, and on a pull request it did not open it acts only when the pull request\'s author applied it', final: false };
  }
  if (actor.toLowerCase() !== pr.author.toLowerCase()) {
    return {
      reason: `apply-comment: ${actor} applied it, and ${pr.author || 'an account that no longer exists'} opened this pull request. The loop did not open it, so its author fixes it; `
        + 'it carries out apply-comment here only when the author applies the label and wrote the comment',
      final: true,
    };
  }
  return undefined;
}

/** What an `apply-comment` item owes the operator: an answer, naming their comment where one was waiting. */
const asking = (instruction?: { id: number }): OperatorAsk => ({ label: APPLY_COMMENT_LABEL, ...(instruction ? { comment: instruction.id } : {}) });

/**
 * Why an `apply-comment` label carries out nothing: whose comments it carries out here, what became of
 * theirs, and whose newer comment was passed over. It names logins and no comment, so that the answer
 * is the same one until the situation changes.
 */
function whyNothing(
  comments: ReadonlyArray<Comment>, by: string, on: { outside: boolean; unnamed: boolean }, account: LoopAccount,
): string {
  const theirs = operatorComment(comments, by, account);
  const passedOver = comments.slice(theirs ? comments.indexOf(theirs) + 1 : 0)
    .findLast((c) => c.author !== '' && !c.author.endsWith('[bot]') && c.author.toLowerCase() !== by.toLowerCase() && !writtenByLoop(c, account) && !saysNothing(c.body))?.author;
  const rule = on.outside
    ? `The loop did not open this pull request, so it carries out only comments by its author, ${by}.`
    : `On a pull request it opened, the loop carries out the newest comment by whoever applied the label, which is ${by}${on.unnamed ? ' (GitHub did not say who applied it, so this is the account the loop posts as)' : ''}.`;
  const state = theirs
    ? `${by}'s newest comment was already carried out.`
    : `No comment here is ${by}'s own; the loop's comments, and any that another account edited, do not count.`;
  const other = passedOver === undefined ? ''
    : on.outside ? ` The newer comment by ${passedOver} was not carried out, because ${passedOver} did not open the pull request.`
      : ` The newer comment by ${passedOver} was not carried out, because ${passedOver} did not apply the label; ${passedOver} can apply it to have that comment carried out.`;
  return `apply-comment: nothing of yours is waiting. ${rule} ${state}${other} A new comment by ${by} is carried out on the next pass`;
}

/** What this fix run is answering, for the reason a person reads. */
function describe(review: { findings: number } | undefined, instruction: unknown): string {
  if (instruction) return 'an operator comment';
  return `findings=${review?.findings ?? 0}`;
}
