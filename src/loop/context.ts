import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { ActionId, DispatchRequest, RuntimeId } from '../core/authority.js';
import { toAuthorityRequest } from '../commands.js';
import type { DispatchCommandResult, DispatchTaskInput } from '../commands.js';
import { grantAtCapacity } from '../core/authorize.js';
import { holdsRunCapacity } from '../core/run.js';
import type { RunRecord } from '../core/run.js';
import type { OutcomeKind } from '../core/outcome.js';
import type { LoopRecord } from '../eval/scorecard.js';
import type { PullRequest } from './github.js';
import type { Family, ResolvedStopLine, Tier } from './policy.js';
import { familyOf, resolveStopLine, stageOptions, tierLabel } from './policy.js';
import { loopName, ticketOf } from './markers.js';
import { ownWorkRule } from './own-work.js';
import { promptDigest } from './prompts.js';
import type { PromptStage } from './prompts.js';
import { rankOptions, renderChoice, weeklyRoom } from './ranking.js';
import type { OptionReport, WeeklyRoom } from './ranking.js';
import type { ActResult, HeldBy, Item, PassContext, PassStage, StagePlan } from './types.js';
import { causeKey, passedOver, refusalCauses, stageCause } from './causes.js';
import type { BlockCause, MissingGrant } from './causes.js';
import { beforeDispatch, CapacityWait, freeGrant, modelRan, untilFree, usingGrant } from './act-queue.js';
import { beginWork, endWork } from './kept-work.js';
import type { KeptWork } from './kept-work.js';

// The whole label vocabulary is declared in one place; re-exported here so the
// stages that already read HUMAN through this module keep their import.
export { HUMAN_LABEL } from './labels.js';
export { ticketOf };

/** A filesystem-safe name for the target repository. */
export function slugDir(slug: string): string {
  return slug.replace(/[^A-Za-z0-9._-]+/g, '_');
}

/**
 * A ticket's stop-line, or the default for a pull request that is not ticket work.
 *
 * The stop-line itself comes from the ticket's labels, since `type:` and
 * `effort:` are ticket properties. `labels` is the wider set the stages read to
 * see whether a person has spoken — a pull request's own labels join it, so
 * `HUMAN` stops a pull request whether or not it has a ticket to carry it.
 */
export async function stopLineOfPull(ctx: PassContext, pr: PullRequest): Promise<ResolvedStopLine & { ticket?: number; labels: string[] }> {
  const own = pr.labels ?? [];
  const ticket = ticketOf(pr);
  if (ticket === undefined) return { ...resolveStopLine(ctx.policy, []), labels: [...own] };
  const issue = ctx.issues.find((i) => i.number === ticket) ?? await ctx.issue(ticket);
  const ticketLabels = issue?.labels ?? [];
  return {
    ...resolveStopLine(ctx.policy, ticketLabels),
    ticket,
    labels: [...new Set([...ticketLabels, ...own])],
  };
}

/**
 * Which family wrote a pull request, read from its newest commit.
 *
 * The store configuration states the rule: a `Co-Authored-By:` trailer naming a
 * Claude model means claude, one naming a GPT model means pi, and neither means
 * the family of the first sweep row in the table.
 */
/**
 * The Co-Authored-By line a loop stage stamps on its commits. It names the
 * family `authorFamily` reads back, so the independent reviewer is chosen by
 * the model that actually ran, whichever runtime the stage tier names.
 */
export function modelTrailer(tier: Tier, stage: 'sweep' | 'fix'): string {
  return familyOf(tier.runtime) === 'claude'
    ? `Co-Authored-By: Claude ${tier.model} (${loopName()} ${stage} stage) <noreply@anthropic.com>`
    : `Co-Authored-By: GPT ${tier.model} (${loopName()} ${stage} stage) <noreply@openai.com>`;
}

export async function authorFamily(ctx: PassContext, pr: PullRequest): Promise<{ family: Family; basis: string }> {
  const commits = await ctx.commits(pr.number);
  const newest = commits[commits.length - 1];
  const trailers = (newest?.message ?? '').split('\n').filter((l) => /^co-authored-by:/i.test(l.trim()));
  if (trailers.some((l) => /claude/i.test(l))) return { family: 'claude', basis: 'newest commit carries a Claude Co-Authored-By trailer' };
  if (trailers.some((l) => /\bgpt/i.test(l))) return { family: 'pi', basis: 'newest commit carries a GPT Co-Authored-By trailer' };
  const sweep = stageOptions(ctx.policy, 'sweep')[0]!;
  const family = familyOf(sweep.runtime);
  return { family, basis: `no model trailer on the newest commit; the first sweep row runs on ${sweep.runtime}` };
}

/** How every reason that names such a run says so; the status comments look for it. */
export const RUN_UNCONFIRMED = 'nobody has confirmed stopped';

/** The reason an item waits when a killed loop left a run of its task: authority refuses another beside it, and only a person can settle it. */
export const waitsOnRun = (taskId: string): string => `it waits on a run ${RUN_UNCONFIRMED} (${howToSettle(taskId)})`;

/** How the operator settles a run nobody has confirmed stopped; without a runtime, both ways are named. */
export function howToSettle(taskId: string, runtime?: RuntimeId): string {
  const command = runtime === undefined ? '`agentsys recover`, or `agentsys resolve-pi` for a Pi run,' : runtime === 'pi-local' ? '`agentsys resolve-pi`' : '`agentsys recover`';
  return `\`agentsys status --task ${taskId}\` finds it; once it has stopped, ${command} settles it`;
}

/**
 * Plan each pull request on its own, so one the stage cannot read does not cost the others their turn,
 * their label or their comment. The failures are one fault for the stage, however many there are.
 */
export async function eachPull(plan: StagePlan, pulls: readonly PullRequest[], planOne: (pr: PullRequest) => Promise<void>): Promise<void> {
  const failed: string[] = [];
  for (const pr of pulls) {
    try {
      await planOne(pr);
    } catch (err) {
      (plan.unplanned ??= []).push(pr.number);
      failed.push(`PR #${pr.number}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (failed.length > 0) {
    plan.faults.push({
      stage: plan.stage, kind: 'error', subject: `${plan.stage} stage`,
      detail: `planning ${failed.length} of ${pulls.length} pull request(s) threw; their labels and comments stay as they were`, evidence: failed.join('\n'),
    });
  }
}

const setupStarts = new Map<string, string>();

export function isolatedWorktreeDir(stateDir: string, name: string): string {
  // Never nest a target beneath the controller's package/config ancestors. The
  // old state/worktrees tree is deliberately left untouched for recovery.
  const namespace = createHash('sha256').update(stateDir).digest('hex').slice(0, 20);
  const root = join('/var/tmp', `agentsys-workers-${process.getuid?.() ?? 'local'}`, namespace);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const dir = join(root, slugDir(name));
  setupStarts.set(dir, new Date().toISOString());
  return dir;
}

export function worktreeDir(ctx: PassContext, name: string): string {
  return isolatedWorktreeDir(ctx.stateDir, name);
}

export function outputPath(ctx: PassContext, taskId: string): string {
  const dir = join(ctx.stateDir, 'out');
  mkdirSync(dir, { recursive: true });
  return join(dir, `${slugDir(taskId)}-${randomUUID()}.md`);
}

/**
 * The text a run produced: the file it was told to write, or, failing that, the
 * final answer a `claude-local` run leaves in its stdout.
 */
export function readOutput(path: string | undefined, result: DispatchCommandResult): string | undefined {
  // An interrupted runtime's file is retained evidence, never a finished answer.
  if (result.outcome.kind !== 'completed') return undefined;
  path = result.run?.outputPath ?? path;
  if (path !== undefined && existsSync(path)) {
    const text = readFileSync(path, 'utf8').trim();
    if (text !== '') return text;
  }
  const evidenceDir = result.run?.evidenceDir;
  const stdout = evidenceDir ? join(evidenceDir, 'claude-local-stdout.json') : undefined;
  if (stdout && existsSync(stdout)) {
    try {
      const parsed = JSON.parse(readFileSync(stdout, 'utf8')) as { result?: unknown };
      if (typeof parsed.result === 'string' && parsed.result.trim() !== '') return parsed.result.trim();
    } catch { /* no readable final answer */ }
  }
  const piEvents = evidenceDir ? join(evidenceDir, 'pi-rpc-events.jsonl') : undefined;
  if (piEvents && existsSync(piEvents)) {
    const lines = readFileSync(piEvents, 'utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const event = JSON.parse(lines[i]!) as { type?: unknown; message?: { role?: unknown; content?: unknown } };
        if (!['message', 'message_end'].includes(String(event.type)) || event.message?.role !== 'assistant' || !Array.isArray(event.message.content)) continue;
        const text = event.message.content.map((block) => {
          if (!block || typeof block !== 'object') return '';
          const value = block as { type?: unknown; text?: unknown };
          return value.type === 'text' && typeof value.text === 'string' ? value.text : '';
        }).filter(Boolean).join('');
        if (text.trim() !== '') return text.trim();
      } catch { /* keep looking for the last readable assistant message */ }
    }
  }
  return undefined;
}

/** The reply a completed run left behind, read as `readOutput` reads a fresh one. */
export function retainedReply(run: RunRecord): string | undefined {
  if (run.status !== 'completed') return undefined;
  return readOutput(run.outputPath, { outcome: { kind: 'completed', taskId: run.taskId, summary: '', nextAction: '' }, recovered: [], run, runtimeDispatched: true });
}

export interface ModelRun {
  stage: PassStage;
  /** The versioned template the prompt was rendered from. */
  template: PromptStage;
  /** The store-config tier the run is dispatched at. */
  tier: Tier;
  taskId: string;
  prompt: string;
  cwd: string;
  actions: ActionId[];
  entry?: 'skill' | 'review-pr' | 'prompt';
  timeoutMs: number;
  outputPath?: string;
  loop?: LoopRecord;
}

/** What a dispatch came to, with why when it did not complete. */
export type ModelResult = DispatchCommandResult & HeldBy & { causes?: BlockCause[]; /** For a run that may change files. */ kept?: KeptWork };

/**
 * Whether a dispatch ended without its option having worked on the task: no
 * authority, not ready, or admission or a usage limit refused it. A run that
 * started and failed did.
 */
export const neverStarted = (result: DispatchCommandResult): boolean =>
  !result.runtimeDispatched || result.outcome.kind === 'quota-waiting' || result.outcome.kind === 'setup-blocked'
  || (result.outcome.kind === 'checks-failed' && result.outcome.promptNotSent === true);

/**
 * Dispatch one model run through the coordinator.
 *
 * Every model run the loop makes goes through here and so through `dispatchTask`:
 * authority, then admission, then the adapter, with a scorecard written whatever
 * the outcome. The tier is the store configuration's; the estimate is the bound
 * the same row states, cited by line.
 */
export async function runModel(ctx: PassContext, run: ModelRun): Promise<ModelResult> {
  const setupStartedAt = setupStarts.get(run.cwd) ?? new Date().toISOString();
  setupStarts.delete(run.cwd);
  // Ask first. A dispatch admission refuses is still a recorded run, and a loop
  // retrying blocked work every pass would fill the record with refusals.
  const available = await tierAvailability(ctx, run.stage, run.tier, run.taskId, run.actions, run.entry ?? 'prompt');
  // A grant at its concurrency limit is busy, not closed: the run waits for a slot rather than reporting a refusal.
  if (!available.ok && available.capacity) {
    freeGrant();
    throw new CapacityWait([available.capacity], available.reason);
  }
  if (available.ok && available.grant) usingGrant(available.grant);
  if (!available.ok) {
    return {
      outcome: { kind: available.kind, taskId: run.taskId, summary: `not dispatched: ${available.reason}`, nextAction: 'The next pass asks again.' },
      recovered: [],
      runtimeDispatched: false,
      ...heldBy([available]),
      causes: available.causes,
    };
  }
  // A run that may change files has what it changed saved before its worktree goes, whatever it came to.
  const writes = run.actions.includes('author-changes');
  if (writes) await beginWork(ctx, run.cwd, run.taskId);
  const ended = await dispatchHolding(ctx, {
    taskId: run.taskId,
    repo: ctx.slug,
    workClass: `loop-${run.stage}`,
    runtime: run.tier.runtime,
    profile: 'default',
    actions: run.actions,
    triggerSource: ctx.triggerSource,
    ...(run.actions.includes('open-pr') ? { prBase: ctx.base } : {}),
    prompt: run.prompt,
    repoPath: run.cwd,
    ...(run.outputPath ? { outputPath: run.outputPath } : {}),
    loop: run.loop ?? { stage: run.stage, item: run.taskId, workType: 'unknown' },
    setupStartedAt,
    settings: { model: run.tier.model, effort: run.tier.effort },
    estimate: {
      fiveHourPercent: run.tier.fiveHourPercent,
      weeklyPercent: run.tier.weeklyPercent,
      basis: 'operator-bound',
      uncertaintyPercent: 1,
      detail: `operator-set bound, ${run.tier.line}`,
    },
    timeoutMs: run.timeoutMs,
    entry: run.entry ?? 'prompt',
    promptVersion: { template: run.template, digest: promptDigest(run.template) },
  }).catch(async (err: unknown) => {
    if (writes) await endWork(ctx, run.cwd);
    throw err;
  });
  const result: ModelResult = writes ? { ...ended, kept: await endWork(ctx, run.cwd, ended) } : ended;
  const { kind, summary } = result.outcome;
  if (kind === 'completed') return result;
  // The claim counts runs afresh, so a slot another loop took since the preview is found there.
  const busy = grantAtCapacity(result.outcome);
  if (busy) throw new CapacityWait([busy], `no authority on ${run.tier.runtime}: ${summary}`);
  return {
    ...result,
    causes: neverStarted(result)
      ? refusalCauses(run.stage, run.tier, { kind, summary, reason: whyNot(ended), by: 'dispatch', actions: run.actions, ...(result.admission?.windows ? { windows: result.admission.windows } : {}) })
      : [{ key: `the ${run.stage} run on ${run.tier.runtime} failed: ${causeKey(summary)}`, detail: `${tierLabel(run.tier)}: ${whyNot(ended)}`, runtime: run.tier.runtime }],
  };
}

/** The authority question a stage's dispatch asks on one runtime. */
function authorityRequest(ctx: PassContext, stage: PassStage, runtime: RuntimeId, taskId: string, actions: ActionId[]): DispatchRequest {
  return {
    repo: ctx.slug, workClass: `loop-${stage}`, runtime, profile: 'default', actions, triggerSource: ctx.triggerSource, taskId,
    ...(actions.includes('open-pr') ? { prBase: ctx.base } : {}),
  };
}

/**
 * The grants still missing after a pass: the ones it ran into, and the ones an
 * earlier pass did that asking again still finds missing. Asking is a read, so a
 * stage that is not due, or has an empty queue, neither hides a grant that is
 * missing nor keeps naming one that was issued. A runtime the stage no longer
 * lists needs none.
 */
export function missingGrants(ctx: PassContext, met: readonly MissingGrant[], remembered: readonly MissingGrant[]): MissingGrant[] {
  const listed = (g: MissingGrant): boolean => {
    try {
      const options = g.stage === 'review' ? ctx.policy.reviewLadder : stageOptions(ctx.policy, g.stage);
      return options.some((t) => t.runtime === g.runtime);
    } catch { return false; }
  };
  const stillMissing = remembered.filter((g) => {
    if (!listed(g)) return false;
    const asked = ctx.commands.authorize(authorityRequest(ctx, g.stage, g.runtime, `loop-${g.stage}-grant-check`, g.actions));
    return !asked.allowed && asked.outcome.kind === 'awaiting-approval';
  });
  return [...new Map([...stillMissing, ...met].map((g) => [`${g.stage} ${g.runtime} ${g.actions.join(',')}`, g])).values()];
}

/** Dispatch under the grant the queue was told of, and free its slot once the run gave what the item needed. */
async function dispatchHolding(ctx: PassContext, input: DispatchTaskInput): Promise<DispatchCommandResult> {
  beforeDispatch();
  // Every model run of a pass goes through here, a replay trial's included, so none can miss the rule.
  const result = await ctx.commands.dispatch(ctx.onlyWorkOf === undefined ? input : { ...input, prompt: `${input.prompt}\n\n${ownWorkRule(ctx.slug, ctx.onlyWorkOf)}` });
  if (result.runtimeDispatched) modelRan(`${input.taskId} already ran on ${input.settings.model ?? input.runtime}: ${whyNot(result)}`, result.run !== undefined && holdsRunCapacity(result.run));
  if (result.outcome.kind === 'completed') freeGrant();
  return result;
}

/**
 * Dispatch a run of an item that cannot start over, such as a replay trial of a change a
 * model already drafted: it waits for a busy grant where it stands. When nothing in this
 * pass will free the grant, it is refused as it would be anywhere else.
 */
export async function dispatchWaiting(ctx: PassContext, input: DispatchTaskInput): Promise<DispatchCommandResult> {
  for (;;) {
    const authority = ctx.commands.authorize(toAuthorityRequest(input));
    const full = authority.allowed ? undefined : grantAtCapacity(authority.outcome);
    if (full && !authority.allowed && await untilFree(full, authority.outcome.summary)) continue;
    if (authority.allowed && authority.authority.type === 'grant') usingGrant(authority.authority.id);
    const result = await dispatchHolding(ctx, input);
    const lost = grantAtCapacity(result.outcome);
    if (lost && !full && await untilFree(lost, result.outcome.summary)) continue;
    return result;
  }
}

/**
 * Whether a tier could run this task now: authority, runtime readiness, and
 * admission, asked without dispatching or reserving anything. Whenever admission
 * was asked it also reports the weekly window's room, which is what ranks a
 * stage's options against each other.
 *
 * `alsoAuthorized` names actions the task takes after the run — a merge — that
 * the tier's runtime must hold authority for too, so a tier that could run but
 * not finish is not chosen.
 */
export async function tierAvailability(
  ctx: PassContext, stage: PassStage, tier: Tier, taskId: string, actions: ActionId[], entry: 'skill' | 'review-pr' | 'prompt' = 'prompt',
  alsoAuthorized: ActionId[] = [],
): Promise<{ ok: true; room?: WeeklyRoom; grant?: string } | Unavailable> {
  const authority = ctx.commands.authorize(tierRequest(ctx, stage, tier, taskId, actions));
  if (!authority.allowed) {
    const floor = (authority.outcome.details?.['violations'] as string[] | undefined)?.join('; ');
    const reason = `no authority on ${tier.runtime}: ${authority.outcome.summary}${floor ? ` (${floor})` : ''}`;
    const capacity = grantAtCapacity(authority.outcome);
    return {
      ok: false, kind: authority.outcome.kind, reason, ...(capacity ? { capacity } : {}),
      causes: refusalCauses(stage, tier, { kind: authority.outcome.kind, summary: authority.outcome.summary, reason, by: 'authority', actions }),
    };
  }
  const grant = authority.authority.type === 'grant' ? authority.authority.id : undefined;
  if (alsoAuthorized.length > 0) {
    const after = ctx.commands.authorize(authorityRequest(ctx, stage, tier.runtime, taskId, alsoAuthorized));
    // A busy grant still covers the action, and the run's own claim above is what waits for its slot.
    if (!after.allowed && !grantAtCapacity(after.outcome)) {
      const reason = `no authority for ${alsoAuthorized.join(', ')} on ${tier.runtime}: ${after.outcome.summary}`;
      return { ok: false, kind: after.outcome.kind, reason, causes: refusalCauses(stage, tier, { kind: after.outcome.kind, summary: after.outcome.summary, reason, by: 'authority', actions: alsoAuthorized }) };
    }
  }
  const notReady = await ctx.readiness(tier.runtime, entry);
  if (notReady) {
    const reason = `${tier.runtime} not ready: ${notReady.summary}`;
    return { ok: false, kind: notReady.kind, reason, causes: refusalCauses(stage, tier, { kind: notReady.kind, summary: notReady.summary, reason, by: 'readiness', actions }), unready: tier.runtime };
  }
  const admission = await ctx.commands.admissionPreview(tier.runtime, taskId, {
    fiveHourPercent: tier.fiveHourPercent, weeklyPercent: tier.weeklyPercent, basis: 'operator-bound',
    uncertaintyPercent: 1, detail: `operator-set bound, ${tier.line}`,
  });
  const room = weeklyRoom(admission.windows?.find((w) => w.kind === 'weekly'));
  if (!admission.admitted) {
    const summary = admission.reason ?? 'no reason given';
    const reason = `admission refused on ${tier.runtime}: ${summary}`;
    return {
      ok: false, kind: 'quota-waiting', reason,
      causes: refusalCauses(stage, tier, { kind: 'quota-waiting', summary, reason, by: 'admission', actions, ...(admission.windows ? { windows: admission.windows } : {}) }),
      ...(room ? { room } : {}),
    };
  }
  return { ok: true, ...(room ? { room } : {}), ...(grant ? { grant } : {}) };
}

/** What a dispatch of this task on this tier asks authority for. */
export const tierRequest = (ctx: PassContext, stage: PassStage, tier: Tier, taskId: string, actions: ActionId[]): DispatchRequest =>
  ({ ...authorityRequest(ctx, stage, tier.runtime, taskId, actions), settings: { model: tier.model, effort: tier.effort } });

/** Why a tier cannot run a task now. */
export interface Unavailable {
  ok: false;
  reason: string;
  kind: OutcomeKind;
  causes: BlockCause[];
  room?: WeeklyRoom;
  /** The tier's runtime, where what refused the tier is that the runtime cannot start. */
  unready?: RuntimeId;
  /** The grant that covers the tier, where all that refused it is that the grant has no free slot now. */
  capacity?: string;
}

/** The runtimes among these refusals that could not start, for the item they blocked. */
export function heldBy(refused: ReadonlyArray<{ unready?: RuntimeId }>): HeldBy {
  const runtimes = [...new Set(refused.flatMap((r) => r.unready ?? []))];
  return runtimes.length > 0 ? { heldBy: runtimes } : {};
}

/** What a stage asks of its options: the same task the dispatch would be, so the answer is the dispatch's. */
export interface ChoiceRequest {
  stage: PassStage;
  /** The item the choice is for, named in the pass log. */
  subject: string;
  taskId: string;
  actions: ActionId[];
  entry?: 'skill' | 'review-pr' | 'prompt';
  alsoAuthorized?: ActionId[];
  /** The options to choose among, when they are not the stage's own Stage tiers rows: the shape review's. */
  options?: Tier[];
}

export interface Choice extends HeldBy {
  /** The option to run; absent when none could start. */
  tier?: Tier;
  /** Why none could start, each option named with its own reason. */
  reason?: string;
  kind?: OutcomeKind;
  /** What blocked each option that could not start. */
  causes?: BlockCause[];
  reports: OptionReport[];
}

/**
 * Pick which of a stage's options runs this one task.
 *
 * Every option the policy lists for the stage is asked whether it could start —
 * authority, readiness and admission, as a dispatch would meet them — and the
 * ones that could are ranked by weekly room divided by hours until that window
 * resets, highest first. The first is returned. One pass-log line names the
 * choice and every option's numbers or reason.
 */
export async function chooseOption(ctx: PassContext, request: ChoiceRequest): Promise<Choice> {
  const options = request.options ?? stageOptions(ctx.policy, request.stage);
  if (options.length === 0) return { reason: 'no option is listed for it', kind: 'setup-blocked', reports: [] };
  const reports: OptionReport[] = [];
  const refused = new Map<Tier, Unavailable>();
  const causes: BlockCause[] = [];
  const busy = new Map<string, string>();
  const grants = new Map<Tier, string>();
  for (const tier of options) {
    const available = await tierAvailability(ctx, request.stage, tier, request.taskId, request.actions, request.entry ?? 'prompt', request.alsoAuthorized);
    if (available.ok) {
      if (available.grant) grants.set(tier, available.grant);
      reports.push({ tier, ...(available.room ? { room: available.room } : {}) });
    } else {
      if (available.capacity) busy.set(available.capacity, `${tierLabel(tier)}: ${available.reason}`);
      refused.set(tier, available);
      causes.push(...available.causes);
      reports.push({ tier, unavailable: available.reason, ...(available.room ? { room: available.room } : {}) });
    }
  }
  const [best] = rankOptions(reports);
  ctx.log(renderChoice(request.stage, request.subject, best?.tier, reports));
  if (best) {
    holdSlot(ctx, request.stage, best.tier, request.taskId, request.actions, grants.get(best.tier));
    return { tier: best.tier, causes, reports };
  }
  // An option whose grant is only busy will free up; none of them is refused for good.
  if (busy.size > 0) throw new CapacityWait([...busy.keys()], [...busy.values()].join('; '));
  const reason = reports.length === 1
    ? reports[0]!.unavailable!
    : reports.map((r) => `${tierLabel(r.tier)}: ${r.unavailable}`).join('; ');
  return { reason, kind: refused.get(options[0]!)?.kind ?? 'quota-waiting', causes, reports, ...heldBy([...refused.values()]) };
}

/**
 * Take a slot of a tier's grant for the item in hand, or wait. Another item may have taken
 * the last one while this one was asking what could run; the later one waits here, before
 * it writes or fetches anything.
 */
export function holdSlot(ctx: PassContext, stage: PassStage, tier: Tier, taskId: string, actions: ActionId[], grant: string | undefined): void {
  const now = ctx.commands.authorize(tierRequest(ctx, stage, tier, taskId, actions));
  const full = now.allowed ? undefined : grantAtCapacity(now.outcome);
  if (!now.allowed && full) throw new CapacityWait([full], `${tierLabel(tier)}: ${now.outcome.summary}`);
  if (grant) usingGrant(grant);
}

/** The options a stage lists, for a plan's detail line. */
export const optionsLabel = (options: readonly Tier[]): string => options.map((t) => `${t.model}·${t.effort}`).join(' | ');

/** What an item reports when none of its stage's options could start. */
export function noOption(choice: Choice): ActResult {
  const why = `not dispatched: ${choice.reason ?? 'no option could start'}`;
  return { produced: false, summary: why, blocked: `${choice.kind ?? 'quota-waiting'}: ${why}`, ...(choice.causes ? { causes: choice.causes } : {}), ...(choice.heldBy ? { heldBy: choice.heldBy } : {}) };
}

/**
 * In a dry run, turn a dispatch decision into `blocked` when none of its options
 * could run now, and otherwise say which one would — the same authority,
 * readiness and admission a real dispatch meets, asked without dispatching. A
 * real pass lets the choice at dispatch time answer.
 */
export async function previewDispatch(ctx: PassContext, item: Item, request: ChoiceRequest): Promise<void> {
  if (!ctx.options.dryRun || item.decision.kind !== 'dispatch') return;
  let choice: Choice;
  try {
    choice = await chooseOption(ctx, request);
  } catch (err) {
    if (!(err instanceof CapacityWait)) throw err;
    item.decision = { kind: 'dispatch', detail: `${item.decision.detail}; would wait for a free slot (${err.reason})` };
    return;
  }
  item.decision = choice.tier
    ? { kind: 'dispatch', detail: `${item.decision.detail}; would run on ${tierLabel(choice.tier)}` }
    : { kind: 'blocked', reason: `tier unavailable: ${choice.reason}`, ...(choice.causes ? { causes: choice.causes } : {}), ...(choice.heldBy ? { heldBy: choice.heldBy } : {}) };
}

/**
 * What an item reports for a run that gave it no result: why, and the options
 * passed over before it. It is `blocked` only when no runtime started, since a
 * run that failed is an attempt and the next pass makes another.
 */
export function noResult(stage: PassStage, tier: Tier, result: ModelResult, choice?: Choice): HeldBy & { blocked?: string; causes: BlockCause[] } {
  const over = passedOver(choice?.causes);
  const causes = result.causes ?? [stageCause(`the ${stage} run on ${tier.runtime} finished without output`, tier)];
  return { ...(result.runtimeDispatched ? {} : { blocked: whyNot(result) }), causes: [...over, ...causes], ...(result.heldBy ? { heldBy: result.heldBy } : {}) };
}

/** Why a dispatch did not produce a finished run, in one line for the pass log. */
export function whyNot(result: Pick<ModelResult, 'outcome' | 'kept'>): string {
  const why = `${result.outcome.kind}: ${result.outcome.summary}`;
  return result.kept?.said ? `${why.replace(/\.$/, '')}.${result.kept.said}` : why;
}

export const short = (sha: string): string => sha.slice(0, 8);
