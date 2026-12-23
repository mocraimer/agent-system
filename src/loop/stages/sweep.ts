import { AUTO_LABEL } from '../labels.js';
import { grantStanding, UNREAD, unreadFault } from '../grant.js';
import type { TicketText } from '../grant.js';
import { isClaimText, loopComment } from '../markers.js';
import { randomUUID } from 'node:crypto';
import { chooseOption, HUMAN_LABEL, modelTrailer, noOption, noResult, optionsLabel, previewDispatch, runModel, waitsOnRun, whyNot, worktreeDir } from '../context.js';
import type { ChoiceRequest } from '../context.js';
import { closeWorktree, earlierWork, openWorktree } from '../kept-work.js';
import { passedOver, stageCause } from '../causes.js';
import type { BlockCause } from '../causes.js';
import { resolveStopLine, rung, shapeGrants, stageOptions, sweepRunsPerPass } from '../policy.js';
import { sweepPrompt } from '../prompts.js';
import { notRead, ticketChanged, withdrawn } from '../still-stands.js';
import type { ActResult, Item, PassContext, StagePlan } from '../types.js';
import { AT_ONCE } from '../github.js';
import type { Issue } from '../github.js';
import { acceptedShape } from './shape.js';

const ESCALATED_LABEL = 'escalated';

/** The task id a ticket's sweep runs share, so a recovery is a second attempt of the same task. */
export const sweepTaskId = (n: number): string => `loop-sweep-${n}`;

interface Candidate {
  issue: Issue;
  item: Item;
  recovering: boolean;
  claimId?: number;
  shape?: string;
}

/**
 * Rung 2: work granted tickets to an open pull request each, then stop.
 *
 * The loop selects — recovery first, then the oldest ready ticket, as the store
 * configuration says — and writes the claim comment before any work starts. The
 * run itself is `run-ticket` on the sweep tier, in a worktree of the base branch,
 * dispatched through the coordinator. The `sweep runs per pass` row bounds how many
 * tickets one pass works. A ticket whose title or body someone else changed after
 * `auto` was applied is neither started nor resumed.
 */
export async function planSweep(ctx: PassContext): Promise<StagePlan> {
  const { rules, policy } = ctx;
  const stageRung = rung(policy, 'pr-open');
  const plan: StagePlan = { stage: 'sweep', rung: stageRung, items: [], notes: [], faults: [] };

  const granted = ctx.issues
    .filter((i) => i.labels.includes(AUTO_LABEL) && !i.labels.includes('effort'))
    .sort((a, b) => a.number - b.number);

  // Read now, not at the start of the pass: the text checked here is the text the run is given, so a
  // change that lands after this read is in neither.
  const texts = granted.length > 0 ? await readGranted(ctx, plan, granted.map((i) => i.number)) : undefined;

  const recoveries: Candidate[] = [];
  const ready: Candidate[] = [];
  for (const listed of granted) {
    const text = texts?.get(listed.number);
    const issue: Issue = text ? { ...listed, title: text.title, body: text.body } : listed;
    const ref = `#${issue.number}`;
    const stopLine = resolveStopLine(policy, issue.labels);
    const skip = (reason: string): void => { plan.items.push({ ref, stopLine, decision: { kind: 'skip', reason } }); };

    if (issue.labels.includes(ESCALATED_LABEL)) { skip('escalated'); continue; }
    if (issue.assignees.length > 0) { skip(`human assignee (${issue.assignees.join(', ')})`); continue; }
    if (issue.labels.includes(HUMAN_LABEL)) { skip('HUMAN label — not store-defined, left for the operator'); continue; }
    if (stopLine.rung < stageRung.number) { skip(`stop-line ${stopLine.rung} below this stage (${stageRung.number})`); continue; }
    // Where the shape stage grants, it grants tickets in no effort too, and a grant the sweep cannot see is no grant.
    if (shapeGrants(policy) === 'none' && !issue.labels.some((l) => l.startsWith('effort:'))) { skip('in no effort — the effort filter passes it over'); continue; }
    if (texts && !text) { skip('`auto` was removed since the pass began'); continue; }
    const standing = text ? grantStanding(text, await ctx.viewerLogin()) : { ok: false as const, reason: UNREAD };
    const open = standing.ok ? await openDependencies(ctx, issue) : [];
    if (open.length > 0) { skip(`dependency open (${open.map((n) => `#${n}`).join(', ')})`); continue; }

    const comments = await ctx.loopComments(issue.number);
    const claim = comments.filter((c) => isClaimText(c, rules)).pop();
    const pulls = await ctx.store.pullsFromHead(`ticket/${issue.number}`);
    const openPull = pulls.find((p) => (p.state ?? '').toUpperCase() === 'OPEN');
    const mergedPull = pulls.find((p) => (p.state ?? '').toUpperCase() === 'MERGED');

    const accepted = text && await acceptedShape(ctx, text, comments);
    const shape = accepted ? { shape: accepted } : {};

    // Authority refuses a second attempt beside a lost run, and a recovery goes ahead of every ready ticket.
    // Both are a person's to do, so neither hides the other. The grant's ends the reason, as the loop's status lists it by that.
    const lost = ctx.commands.lostRun(sweepTaskId(issue.number)) ? `${waitsOnRun(sweepTaskId(issue.number))}${standing.ok ? '' : `; ${standing.reason}`}` : undefined;

    if (claim) {
      if (openPull) { skip(`claim outstanding; PR already open (#${openPull.number})`); continue; }
      if (mergedPull) { skip(`claim outstanding; PR #${mergedPull.number} merged — the close step's, not the sweep's`); continue; }
      if (ctx.commands.inFlight(sweepTaskId(issue.number))) { skip('claim outstanding; its run is in flight'); continue; }
      if (lost) { skip(`claim outstanding; ${lost}`); continue; }
      if (!standing.ok) { skip(standing.reason); continue; }
      const item: Item = { ref, stopLine, decision: { kind: 'dispatch', detail: 'recover the interrupted attempt' } };
      recoveries.push({ issue, item, recovering: true, claimId: claim.id, ...shape });
      plan.items.push(item);
      continue;
    }
    if (openPull) { skip(`PR already open (#${openPull.number}) with no claim — someone else's work`); continue; }
    if (lost) { skip(lost); continue; }
    if (!standing.ok) { skip(standing.reason); continue; }
    const item: Item = { ref, stopLine, decision: { kind: 'dispatch', detail: 'ready' } };
    ready.push({ issue, item, recovering: false, ...shape });
    plan.items.push(item);
  }

  // Recovery before new work, then oldest first, up to the row's number of tickets.
  const perPass = sweepRunsPerPass(policy);
  const queue = [...recoveries, ...ready];
  const chosen = queue.slice(0, perPass);
  const first = `${perPass === 1 ? 'one ticket' : `${perPass} tickets`} per pass; ${chosen.map((c) => `#${c.issue.number}`).join(', ')} ${chosen.length === 1 ? 'goes' : 'go'} first`;
  for (const other of queue.slice(perPass)) other.item.decision = { kind: 'skip', reason: first };
  // Runs start in the order of the plan's items, so the chosen ones stand there in this order too.
  const places = plan.items.flatMap((item, at) => (chosen.some((c) => c.item === item) ? [at] : []));
  chosen.forEach((c, i) => { plan.items[places[i]!] = c.item; });
  if (chosen.length === 0) plan.notes.push('sweep: nothing dispatchable');
  for (const candidate of chosen) await prepare(ctx, candidate);
  return plan;
}

/** Make a chosen ticket's item a dispatch: what the plan says of it, and what acting on it does. */
async function prepare(ctx: PassContext, chosen: Candidate): Promise<void> {
  const { rules, policy } = ctx;
  const request: ChoiceRequest = {
    stage: 'sweep', subject: `#${chosen.issue.number}`, taskId: sweepTaskId(chosen.issue.number), actions: ['author-changes', 'push-branch', 'open-pr'],
  };
  chosen.item.decision = {
    kind: 'dispatch',
    detail: `${chosen.recovering ? 'recover the interrupted attempt' : 'claim and start'}; run-ticket on ${optionsLabel(stageOptions(policy, 'sweep'))}`,
  };
  await previewDispatch(ctx, chosen.item, request);
  chosen.item.act = async () => {
    const { issue } = chosen;
    const taskId = sweepTaskId(issue.number);
    // A claim is a write other people see. Choose first, so a pass where no option
    // could start does not post and delete one each time.
    const picked = await chooseOption(ctx, request);
    if (!picked.tier) return noOption(picked);
    const tier = picked.tier;
    const left = await withdrawnGrant(ctx, issue);
    if (left) return left;
    let claimId = chosen.claimId;
    let wroteClaim = false;
    let dispatched = false;
    const dir = worktreeDir(ctx, `sweep-${issue.number}`);
    try {
      if (claimId === undefined) {
        claimId = await ctx.store.createComment(issue.number, loopComment({ opening: [rules.CLAIM_MARKER], text: [
          rules.LOOP_CLAIM_LINE,
          '',
          `Claimed by the coordinator's loop in pass ${ctx.passId} to run \`run-ticket\` on this ticket. The claim is`,
          'held while this comment exists; deleting it releases the claim.',
        ] }), AT_ONCE);
        wroteClaim = true;
      }
      await openWorktree(ctx, dir, `origin/${ctx.base}`);
      const existing = await ctx.store.pullsFromHead(`ticket/${issue.number}`);
      if (existing.some((p) => p.state === 'OPEN')) return { produced: false, summary: 'A PR appeared before this sweep attempt began; no work was dispatched.', blocked: 'Inspect the PR and claim before retrying.',
        causes: [stageCause('a pull request for the ticket appeared before the sweep started', tier, 'Inspect the PR and claim before retrying.')] };
      // A one-time line every commit of this attempt carries: a pull request whose
      // commits all carry it is this run's work, not a concurrent actor's.
      const attemptTrailer = `Agent-System-Sweep-Attempt: ${randomUUID()}`;
      const earlier = earlierWork(ctx, taskId);
      const result = await runModel(ctx, {
        loop: { stage: 'sweep', item: `#${issue.number}`, workType: chosen.item.stopLine!.workType, stopLine: chosen.item.stopLine!.rung,
          sweepNoPullAtDispatch: true, sweepBase: ctx.base },
        stage: 'sweep', template: 'sweep', tier, taskId, cwd: dir, actions: ['author-changes', 'push-branch', 'open-pr'], timeoutMs: 3_600_000,
        prompt: sweepPrompt({ repo: ctx.slug, issue, base: ctx.base, claimCommentId: claimId, recovering: chosen.recovering, commitTrailer: `${modelTrailer(tier, 'sweep')}\n${attemptTrailer}`, ...(chosen.shape ? { shape: chosen.shape } : {}),
          ...(earlier !== undefined ? { earlier } : {}) }),
      });
      dispatched = result.runtimeDispatched;
      const after = await ctx.store.pullsFromHead(`ticket/${issue.number}`);
      const opened = after.find((p) => (p.state ?? '').toUpperCase() === 'OPEN');
      const now = await ctx.store.issue(issue.number);
      const escalated = now?.labels.includes(ESCALATED_LABEL) ?? false;
      if (!dispatched) return { produced: false, summary: `not dispatched: ${whyNot(result)}`, ...noResult('sweep', tier, result, picked) };
      const commits = opened && result.outcome.kind === 'completed' && opened.baseRefName === ctx.base
        ? await ctx.store.pullCommits(opened.number) : [];
      const proven = commits.length > 0 && commits.every((c) => c.message.split('\n').includes(attemptTrailer));
      ctx.commands.recordLoop(taskId, {
        stage: 'sweep', item: `#${issue.number}`, workType: chosen.item.stopLine!.workType, stopLine: chosen.item.stopLine!.rung,
        escalated, ...(proven ? { wrote: `PR #${opened!.number}` } : {}),
      });
      if (proven) return { produced: true, summary: `PR #${opened!.number} open from ticket/${issue.number}; every commit carries this attempt's trailer` };
      // A run that failed is the cause; otherwise it is what the finished run left behind.
      const left = (key: string, next?: string): { causes: BlockCause[] } => ({ causes: [...passedOver(picked.causes), ...(result.causes ?? [stageCause(key, tier, next)])] });
      // The PR or escalation is a live observation, not proof that this runtime
      // created it. Another actor can act on the same ticket while it runs.
      if (opened) return { produced: false, summary: `PR #${opened.number} is open from ticket/${issue.number}; ${result.outcome.kind}, but this run's ownership of it is unverified.${result.kept?.said ?? ''}`,
        blocked: 'Inspect the retained run and PR before crediting delivery.',
        ...left('the sweep run finished and an open pull request is not provably its own', 'Inspect the retained run and PR before crediting delivery.') };
      if (escalated) return { produced: false, summary: `Ticket #${issue.number} is escalated; ${result.outcome.kind}, but this run's ownership of that change is unverified.${result.kept?.said ?? ''}`,
        blocked: 'Inspect the retained run and ticket before crediting delivery.',
        ...left('the sweep run finished and the ticket is escalated, not provably by it', 'Inspect the retained run and ticket before crediting delivery.') };
      return { produced: false, summary: `no pull request after the run; ${whyNot(result).replace(/\.?$/, '.')} The claim stays, so the next pass recovers it.`,
        ...left('the sweep run finished without opening a pull request') };
    } finally {
      // A claim for work that never reached a runtime would hold the ticket with
      // nothing behind it; a claim for work that ran is what recovery reads.
      if (wroteClaim && !dispatched && claimId !== undefined) {
        await ctx.store.deleteComment(claimId).catch((err: unknown) => {
          ctx.log(`sweep: could not release claim comment ${claimId} on #${issue.number}: ${err instanceof Error ? err.message : String(err)}`);
        });
      }
      await closeWorktree(ctx, dir);
    }
  };
}

/** Why a ticket whose turn has come is not claimed after all: it, its grant or what it depends on is not as planned. */
async function withdrawnGrant(ctx: PassContext, planned: Issue): Promise<ActResult | undefined> {
  const changed = await ticketChanged(ctx, planned);
  if (changed) return changed;
  const ref = `#${planned.number}`;
  let text;
  try {
    text = await ctx.store.ticketText(planned.number);
  } catch (err) {
    return notRead(`who changed ${ref}`, err);
  }
  // `auto` taken off and applied again covers another text, though every label reads the same.
  const standing = text && grantStanding(text, await ctx.viewerLogin());
  if (!text || !standing?.ok || text.title !== planned.title || text.body !== planned.body) {
    return withdrawn(`the grant of ${ref} stopped covering it${standing && !standing.ok ? ` (${standing.reason})` : ''}`);
  }
  const open = await openDependencies(ctx, planned);
  return open.length > 0 ? withdrawn(`${ref} came to wait on ${open.map((n) => `#${n}`).join(', ')}`) : undefined;
}

/** The tickets this one depends on that are not known to be closed. */
async function openDependencies(ctx: PassContext, issue: Issue): Promise<number[]> {
  const open: number[] = [];
  for (const n of ctx.rules.dependsOn(issue.body)) if ((await ctx.store.issueState(n)) !== 'CLOSED') open.push(n);
  return open;
}

/** The granted tickets' text and history by number, or undefined, with a fault, when GitHub did not give them. */
async function readGranted(ctx: PassContext, plan: StagePlan, numbers: number[]): Promise<Map<number, TicketText> | undefined> {
  try {
    return new Map((await ctx.store.grantedTickets()).map((t) => [t.number, t]));
  } catch (err) {
    plan.faults.push(unreadFault(err));
    plan.unread = numbers.map((n) => `#${n}`);
    return undefined;
  }
}
