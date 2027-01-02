import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { admit } from '../core/admission.js';
import { integrationBase } from '../core/floor.js';
import type { Outcome } from '../core/outcome.js';
import type { RuntimeId } from '../core/authority.js';
import { authorizeDispatch } from '../core/authorize.js';
import { getRun, listRuns, lostDispatcher, spentAttempts } from '../core/run.js';
import type { RunRecord } from '../core/run.js';
import { alive, killGroup, pidReassigned, processRecord, thisMachine } from '../core/proc.js';
import type { Machine, ProcessRecord } from '../core/proc.js';
import { newId, readJson, stateRoot, withLock, writeJson } from '../core/store.js';
import type { AdapterFactory } from '../commands.js';
import { adapterFor, authorizeFrom, dispatchTask, recoverUnsettled } from '../commands.js';
import { listScorecards, recordLoop, recordRepairCycle, recordReview } from '../eval/scorecard.js';
import { missingGrants, retainedReply, short, slugDir, ticketOf } from './context.js';
import { answerAsks, answerKey, answerOnce } from './operator-answer.js';
import { ACCEPT_FINDINGS_LABEL, onPull, pullRefNumber, REVIEW_AGAIN_LABEL, syncStatusLabels } from './labels.js';
import { syncStatusComments } from './status-comment.js';
import {
  findingsAcceptedAt, LOOP_SIGNATURE, loopComment, loopText, loopTexts, newestReviewRestart, parseFaultMarker, renderAcceptedMarker, renderReviewAgainMarker,
  ticketsNamedBy, useMarkerPrefix,
} from './markers.js';
import { wroteIt } from './markers.js';
import type { LoopAccount } from './markers.js';
import type { Repo } from './git.js';
import { AT_ONCE } from './github.js';
import { listUnsent, pruneUnsent } from './unsent.js';
import type { Comment, Issue, PullCommit, PullRequest, Store } from './github.js';
import { buildBoard, runsInFlight } from '../console/facts.js';
import { readPauses } from '../console/pauses.js';
import type { SnapshotSource } from '../console/snapshot.js';
import { ACCOUNT_OUTAGE, deliver, renderMessage, transition } from './notify.js';
import type { Messenger } from './notify.js';
import { ownWorkOnly } from './own-work.js';
import { concurrentRuns, DEFAULT_CONCURRENT_RUNS, limit, namesRuntime, numericLimit, onlyOwnWork, parseStoreConfig, rung, STORE_CONFIG_PATH } from './policy.js';
import { loadQueueRules } from './queues.js';
import type { QueueRules } from './queues.js';
import { noteCurrent } from './current.js';
import { planAssess } from './stages/assess.js';
import { planFix } from './stages/fix.js';
import { planClose } from './stages/close.js';
import { planMerge } from './stages/merge.js';
import { planRelease } from './stages/release.js';
import { outsideReviewRules, planReview } from './stages/review.js';
import { planShape } from './stages/shape.js';
import { planSweep } from './stages/sweep.js';
import { planVerify } from './stages/verify.js';
import { improveDue, improveSettings, planImprove } from './stages/improve.js';
import type { ImproveDeps } from './stages/improve.js';
import type { LoopState, PassReport, StageReport } from './supervisor.js';
import {
  classify, emptyState, postStatus, renderPassLog, renderStatus, reportFaults, stageReport,
  grantsMet, readFault,
} from './supervisor.js';
import type { ActResult, Fault, LoopCommands, PassContext, PassOptions, PassStage, ReviewedState, RuntimeProbe, StageName, StagePlan } from './types.js';
import { STAGES } from './types.js';
import { ActQueue, beforeDispatch, CapacityWait, claimed, startingOn, subjectOf } from './act-queue.js';
import { workerEnvironment } from '../core/worker-env.js';

const PLANNERS: Record<StageName, (ctx: PassContext) => Promise<StagePlan>> = {
  shape: planShape,
  assess: planAssess,
  sweep: planSweep,
  review: planReview,
  fix: planFix,
  merge: planMerge,
  close: planClose,
  release: planRelease,
  verify: planVerify,
};

/** The stages whose plans say where a pull request stands. */
const SPEAKS_FOR_PULLS: ReadonlySet<string> = new Set(['review', 'fix', 'merge']);

/** Where the loop keeps its state for one target repository. */
export const loopDir = (slug: string): string => join(stateRoot(), 'loop', slugDir(slug));

export function readState(slug: string): LoopState {
  return readJson<LoopState>(join(loopDir(slug), 'state.json')) ?? emptyState(slug);
}

function writeState(state: LoopState): void {
  writeJson(join(loopDir(state.repo), 'state.json'), state);
}

/* --------------------------------------------------------------------- lock */

export class LoopBusyError extends Error {
  override readonly name = 'LoopBusyError';
}

export const lockPath = (slug: string): string => join(stateRoot(), 'locks', `loop-${slugDir(slug)}.pid`);

/** The lock as it stands. One that is empty or cut off, as a power cut leaves it, names no holder. */
function readLock(path: string): (ProcessRecord & { startedAt: string }) | undefined {
  try {
    return readJson(path);
  } catch (err) {
    if (err instanceof SyntaxError) return undefined;
    throw new Error(`Could not read the loop's lock ${path}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

/** Whether a lock's holder is a process of this machine, still live, other than this one. */
const heldByAnother = (held: ProcessRecord, here: Machine): boolean =>
  held.pid !== process.pid && held.host === here.host && !pidReassigned(held, here) && alive(held.pid);

/**
 * One loop per target repository, held for the life of the loop process.
 *
 * Separate from the store's short-section admission locks: a pass can run for
 * an hour. This lock names its holder's pid and when it started, and a holder that
 * is no longer running, was running in an earlier boot, or whose pid something else
 * has now, has no claim to it — which is how a loop killed mid-pass leaves nothing
 * that blocks the next one.
 * Reading it and taking it over are one step, so of two starts only one gets it.
 */
export function acquireLoopLock(slug: string): () => void {
  const path = lockPath(slug);
  mkdirSync(join(stateRoot(), 'locks'), { recursive: true });
  const here = processRecord();
  withLock(`loop-${slugDir(slug)}`, () => {
    const held = readLock(path);
    if (held && heldByAnother(held, here)) {
      throw new LoopBusyError(`A loop for ${slug} is already running as process ${held.pid} (since ${held.startedAt}). Stop it before starting another.`);
    }
    // What a crashed loop noted is believed again once this process, which may have its id, holds the lock.
    noteCurrent(slug, undefined);
    writeJson(path, { ...here, startedAt: new Date().toISOString() });
  });
  return () => {
    const current = readLock(path);
    if (current?.pid === process.pid) rmSync(path, { force: true });
  };
}

/**
 * The live process holding a repository's loop on this machine, for a reader: nothing is taken.
 * A reader's own hold, as the console's while it merges, is not a loop that is up.
 */
export function loopHolder(slug: string): number | undefined {
  const held = readLock(lockPath(slug));
  const here = thisMachine();
  return held && heldByAnother(held, here) ? held.pid : undefined;
}

/**
 * Ask again about every runtime whose fault is on record, unless a stage already did.
 * With nothing to dispatch no stage asks, and a runtime nobody asked about has not been
 * shown to start. The question is the one it failed: Pi can start and still lack a skill.
 */
async function recheckRuntimes(ctx: PassContext, known: LoopState['faults']): Promise<void> {
  for (const { probe } of Object.values(known)) {
    if (!probe || !namesRuntime(ctx.policy, probe.runtime)) continue;
    try {
      await ctx.readiness(probe.runtime, probe.entry);
    } catch (err) {
      ctx.log(`${probe.runtime}: could not be asked whether it starts: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/**
 * One fault per runtime that could not start. Its subject is the runtime alone, so
 * later passes update the same issue.
 */
function runtimeFaults(ctx: PassContext): Fault[] {
  const first = new Map<RuntimeId, Fault>();
  for (const { runtime, entry, outcome } of ctx.readinessAnswers) {
    if (!outcome || first.has(runtime)) continue;
    first.set(runtime, {
      stage: 'runtime', kind: 'error', subject: runtime, probe: { runtime, entry },
      detail: `${runtime} is not ready; the evidence is its own words`,
      evidence: [outcome.summary, `Next: ${outcome.nextAction}`].join('\n'),
    });
  }
  return [...first.values()];
}

/** Whether this pass shows a runtime's fault gone: it answered ready, or the policy no longer names it. */
const showsRepaired = (ctx: PassContext | undefined, probe: RuntimeProbe): boolean => ctx !== undefined
  && (!namesRuntime(ctx.policy, probe.runtime)
    || ctx.readinessAnswers.some((a) => a.runtime === probe.runtime && a.entry === probe.entry && !a.outcome));

/* ------------------------------------------------------------ production wiring */

/**
 * What a pass reads of the run history and the scorecards, read once.
 *
 * Every stage asks about runs — which reviews ran, which task is in flight, how much of
 * a grant is spent — and the history is every run record the installation ever kept. A
 * pass reads it once, after recovery, and adds each run it records itself, so a later
 * stage sees what an earlier one dispatched without reading the history again. Runs
 * another process records meanwhile are not in the copy: that is why it is only ever a
 * preview. A claim reads the history afresh inside the dispatch lock, whatever a stage
 * planned from.
 */
export class PassHistory {
  private runs: Map<string, RunRecord> | undefined;
  private wrote: Set<string> | undefined;

  list(): RunRecord[] {
    this.runs ??= new Map(listRuns().map((r) => [r.id, r]));
    return [...this.runs.values()];
  }

  /** A run this pass recorded, as the dispatch returned it. */
  record(run: RunRecord): void {
    if (this.runs) this.runs.set(run.id, run);
  }

  /** Recovery rewrites run records, so a copy taken before it is dropped. */
  forget(): void {
    this.runs = undefined;
  }

  /** Whether a scorecard says the loop wrote this. */
  wroteIt(what: string): boolean {
    this.wrote ??= new Set(listScorecards().flatMap((c) => (c.loop?.wrote ? [c.loop.wrote] : [])));
    return this.wrote.has(what);
  }

  noteWrote(what: string | undefined): void {
    if (what !== undefined) this.wrote?.add(what);
  }
}

/** The coordinator's own dispatch, authority, admission and scorecard paths, as the loop uses them. */
export function coordinatorCommands(factory: AdapterFactory = adapterFor, log: (line: string) => void = () => {}): LoopCommands {
  const history = new PassHistory();
  // Read again before a run counts as lost: it may have ended, and its process gone, since the pass's copy was made.
  const lost = (r: RunRecord): boolean => lostDispatcher(r) && lostDispatcher(getRun(r.id) ?? r);
  const guarded = (what: string, fn: () => unknown): void => {
    try {
      fn();
    } catch (err) {
      log(`scorecard: could not record ${what}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  return {
    dispatch: async (input) => {
      const result = await dispatchTask(input, factory, undefined, { history, beforeClaim: beforeDispatch, onClaimed: claimed });
      if (result.run) history.record(result.run);
      return result;
    },
    // A preview, so it counts from the pass's copy, and reads again only what would refuse. The claim reads the history afresh.
    authorize: (req) => authorizeFrom(history, req, { starting: startingOn }),
    readiness: (runtime, entry = 'prompt') => factory(runtime).checkReadiness(entry),
    admissionPreview: async (runtime, taskId, estimate) => {
      const adapter = factory(runtime);
      const decision = await admit({
        subscriptionId: adapter.capabilities.subscriptionId, taskId, runId: `preview-${taskId}`, estimate,
        readUsage: () => adapter.readUsage(), preview: true,
      });
      return decision.admitted
        ? { admitted: true, windows: decision.windows }
        : { admitted: false, reason: decision.outcome?.summary ?? 'refused', windows: decision.windows };
    },
    recover: async () => {
      await recoverUnsettled(undefined, factory);
      history.forget();
    },
    inFlight: (taskId) => history.list().some((r) => r.taskId === taskId && r.status === 'running' && !lostDispatcher(r)),
    lostRun: (taskId) => history.list().some((r) => r.taskId === taskId && lost(r)),
    wroteComment: (commentId) => history.wroteIt(`comment ${commentId}`),
    reviewsRun: (repo, pr) => {
      const reviews = history.list().filter((r) => r.repo === repo && r.workClass === 'loop-review' && r.loop?.stage === 'review' && r.loop.item === `PR #${pr}`
        && r.loop.head !== undefined
        // A run the runtime never started, or whose prompt was never sent, reviewed nothing.
        && r.runtimeDispatched !== false && r.promptNotSent !== true && r.status !== 'quota-waiting')
        .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
      const seen = new Set<string>();
      return reviews.flatMap((r): ReviewedState[] => {
        const state = { head: r.loop!.head!.toLowerCase(), ...(r.loop!.bodyDigest ? { bodyDigest: r.loop!.bodyDigest.toLowerCase() } : {}) };
        const key = `${state.head}:${state.bodyDigest ?? ''}`;
        if (seen.has(key)) return [];
        seen.add(key);
        return [state];
      });
    },
    retainedReviews: (repo, pr, at) => {
      const runs = history.list().filter((r) => r.repo === repo && r.workClass === 'loop-review' && r.loop?.stage === 'review' && r.loop.item === `PR #${pr}`
        && r.status === 'completed' && r.loop.head?.toLowerCase() === at.head && r.loop.bodyDigest?.toLowerCase() === at.bodyDigest)
        .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
      // A recorded run started before it was recorded, so this leaves out the recorded ones as well.
      const recordedAt = runs.filter((r) => r.loop!.wrote !== undefined).map((r) => r.timing?.adoptionEndedAt ?? r.endedAt ?? r.startedAt).sort().at(-1);
      return runs.filter((r) => recordedAt === undefined || r.startedAt > recordedAt).map((r) => {
        const reply = retainedReply(r);
        return {
          runId: r.id, taskId: r.taskId, startedAt: r.startedAt, endedAt: r.timing?.providerEndedAt ?? r.endedAt ?? r.startedAt,
          runtime: r.runtime, model: r.settings.resolved.model, effort: r.settings.resolved.effort,
          ...(r.settings.observed.model !== 'unknown' ? { observedModel: r.settings.observed.model } : {}),
          ...(r.loop!.independent !== undefined ? { independent: r.loop!.independent } : {}),
          ...(r.sessionId ? { sessionId: r.sessionId } : {}),
          ...(reply !== undefined ? { reply } : {}),
          ...(r.loop!.resultToken ? { token: r.loop!.resultToken } : {}),
        };
      });
    },
    attempts: (req) => {
      const runs = spentAttempts(req.taskId, history.list());
      const covered = authorizeDispatch(req, { checkCapacity: false });
      const newest = [...runs].sort((a, b) => a.startedAt.localeCompare(b.startedAt)).at(-1);
      const permitted = covered.allowed ? covered.limits.maxAttempts : newest?.limits.maxAttempts;
      return { used: runs.length, ...(permitted !== undefined ? { permitted } : {}), unconfirmed: runs.some((r) => r.status === 'remote-uncertain' || lost(r)) };
    },
    attestedDescription: (repo, pr, head) => {
      const attested = history.list().filter((r) => r.repo === repo && r.delivery?.status === 'delivered' &&
        r.delivery.source === 'operator-attested')
        .map((r) => r.loop?.attestedDelivery)
        .filter((d) => d?.kind === 'description' && d.pr === pr && d.head === head)
        .sort((a, b) => b!.at.localeCompare(a!.at))[0];
      return attested ? { ...(attested.reviewCommentAtAttestation ? { reviewCommentAtAttestation: attested.reviewCommentAtAttestation } : {}),
        ...(attested.round ? { round: attested.round } : {}), ...(attested.bodyDigest ? { bodyDigest: attested.bodyDigest } : {}) } : undefined;
    },
    recordLoop: (taskId, record, runId) => guarded(`the loop record for ${taskId}`, () => {
      const card = recordLoop(`card_${taskId}`, record, runId);
      history.noteWrote(record.wrote);
      // It wrote to the run's own record, which the pass's copy has to show.
      const about = runId ?? card.runIds.at(-1);
      const run = about === undefined ? undefined : getRun(about);
      if (run) history.record(run);
    }),
    recordReview: (taskId, input) => guarded(`the review for ${taskId}`, () => recordReview(`card_${taskId}`, input)),
    recordRepair: (taskId, input) => guarded(`the repair for ${taskId}`, () => recordRepairCycle(`card_${taskId}`, input)),
    exec: (command, args, options) => new Promise((resolve) => {
      // What a stage runs in a worktree on a ticket's behalf, a test suite or a
      // recipe, can run `agentsys`: it gets a state directory of its own.
      const worker = workerEnvironment({ ...process.env, ...options.env });
      // Its own process group, so a timeout stops a test runner's browsers too.
      const proc = spawn(command, args, { cwd: options.cwd, env: worker.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
      let stdout = '';
      let stderr = '';
      proc.stdout.on('data', (d: Buffer) => { stdout += d.toString('utf8'); });
      proc.stderr.on('data', (d: Buffer) => { stderr += d.toString('utf8'); });
      const timer = setTimeout(() => { if (proc.pid !== undefined) killGroup(proc.pid); worker.dispose(); }, options.timeoutMs);
      proc.on('error', (err) => { clearTimeout(timer); worker.dispose(); resolve({ code: null, stdout, stderr: `${stderr}${err.message}` }); });
      proc.on('close', (code) => { clearTimeout(timer); worker.dispose(); resolve({ code, stdout, stderr }); });
    }),
  };
}

export interface PassDeps {
  repo: Repo;
  store: Store;
  commands: LoopCommands;
  /** Queue rules; loaded from the repository when absent. */
  rules?: QueueRules;
  log?: (line: string) => void;
  now?: () => Date;
  /** Aborted when the loop is asked to stop: the pass finishes the item in hand and goes no further. */
  signal?: AbortSignal;
  /** Pulls the operator in when something new needs them; absent, the pass notifies nobody. */
  notify?: NotifyDeps;
  /** What the improve stage proposes through; absent, it ranks and reports but cannot propose. */
  improve?: ImproveDeps;
}

export interface NotifyDeps {
  /** A fresh read of the store, from which the pass works out what needs the operator. */
  snapshots: SnapshotSource;
  /** The GitHub login the status comment mentions. */
  mention?: string;
  messenger: Messenger | { skipped: string };
}

/** Whether the store configuration has this stage at all; only improve can be left out of it. */
function configuredStage(ctx: PassContext, stage: string): boolean {
  if (stage !== 'improve') return STAGES.some((s) => s.name === stage);
  try {
    return !('missing' in improveSettings(ctx.policy));
  } catch { return true; }
}

/** The refs on the board's Needs-you column, read fresh. */
async function needsYouNow(ctx: PassContext, source: SnapshotSource): Promise<string[]> {
  const snapshot = await source.read({ issues: [], pulls: [] });
  const board = buildBoard({
    read: { snapshot },
    coordinator: {
      runsInFlight: runsInFlight(listRuns()),
      scorecards: [],
      paused: readPauses(ctx.slug),
    },
    rules: ctx.rules,
    policy: ctx.policy,
  });
  return board.items.filter((i) => i.column === 'Needs you').map((i) => i.ref);
}

/**
 * One pass over every stage.
 *
 * Reads the store, the policy and the queue rules once; plans each stage in
 * order and, unless this is a dry run, acts on what it planned. Anything a stage
 * throws is caught, reported as that stage's fault, and does not stop the stages
 * after it. The supervisor then classifies the pass, updates the status comment,
 * and opens or updates one issue per fault — none of which a dry run does.
 */
export async function runPass(deps: PassDeps, options: PassOptions): Promise<PassReport> {
  const now = deps.now ?? (() => new Date());
  const startedAt = now();
  const passId = newId('pass');
  const lines: string[] = [];
  const log = (line: string): void => { lines.push(line); deps.log?.(line); };
  const slug = await deps.repo.slug();
  const state = readState(slug);
  /** For a reader while the pass runs, which otherwise sees nothing of it until it ends. A dry run writes nothing. */
  const noteStage = (stage?: PassStage): void => {
    if (!options.dryRun) noteCurrent(slug, { state: 'pass', passId, startedAt: startedAt.toISOString(), ...(stage ? { stage, stageAt: now().toISOString() } : {}) }, log);
  };
  noteStage();
  const stages: StageReport[] = [];
  const faults: Fault[] = [];
  let statusHome: string | undefined;
  let stallAfter = Number.POSITIVE_INFINITY;
  let ctx: PassContext | undefined;
  let slots = DEFAULT_CONCURRENT_RUNS;
  /** The policy's bounds were read. Without them no stage runs: a bound nobody can read is not a default. */
  let ready = false;
  const setupFault = (detail: string, err: unknown): void => {
    faults.push({ stage: 'setup', kind: 'error', subject: 'pass setup', detail, evidence: err instanceof Error ? err.message : String(err) });
  };

  // Every marker the pass reads must come from the account the loop posts as. Without that
  // account no marker can be trusted, so the pass reads none, acts on nothing and says why.
  let account: LoopAccount | undefined;
  try {
    account = await resolveLoopAccount(deps.store);
  } catch (err) {
    faults.push({ stage: 'setup', kind: 'error', subject: 'loop account', detail: err instanceof Error ? err.message : String(err), evidence: err instanceof Error ? err.message : String(err) });
  }

  if (account !== undefined) try {
    ctx = await buildContext(deps, options, { slug, passId, startedAt, state, log, account });
    statusHome = limit(ctx.policy, 'status home').value;
    stallAfter = numericLimit(ctx.policy, 'stalled after passes');
    slots = concurrentRuns(ctx.policy);
    ready = true;
  } catch (err) {
    setupFault('the pass could not read its policy or the store, so no stage ran', err);
  }
  // Recovery needs neither: runs a dead process left are settled even by a pass that can start nothing.
  if (!options.dryRun) {
    try {
      await deps.commands.recover();
    } catch (err) {
      setupFault('recovering earlier runs failed', err);
    }
  }

  let ranImprove = false;
  /** Every stage the pass took, in order: a plan, or the report of a stage paused by the operator. */
  const taken: Array<StagePlan | StageReport> = [];
  const subjects = (ref: string): string[] => {
    const pull = ctx?.pulls.find((p) => p.number === pullRefNumber(ref));
    const ticket = pull && /^ticket\/(\d+)$/.exec(pull.headRefName)?.[1];
    return [subjectOf(ref), ...(ticket ? [`#${ticket}`] : [])];
  };
  const queue = new ActQueue(slots, deps.signal, subjects, (item) => {
    const n = Number(/#(\d+)/.exec(item.ref)?.[1]);
    if (ctx && Number.isInteger(n)) ctx.forget(n);
  });
  /** Wait until the next stage may be planned, then plan it; its dispatch items start as slots allow. */
  const take = async (c: PassContext, plan: () => Promise<StagePlan>): Promise<StagePlan> => {
    const before = queue.taken();
    const planned = await plan();
    if (!options.dryRun) {
      queue.skipTaken(planned, before);
      queue.add(planned);
    }
    taken.push(planned);
    return planned;
  };

  if (ctx && ready) {
    // Before any stage reads it: an acceptance is about the head the person was
    // looking at, so it is written down against that head and the label taken
    // back. Left as a label it would go on accepting whatever got pushed next.
    if (!options.dryRun) {
      try {
        for (const line of await pinAcceptances(ctx)) log(line);
      } catch (err) {
        // This runs before any stage. Letting it throw would cost the whole pass
        // over one label, so whatever is left waits for the next one instead.
        log(`pass ${passId}: stopped pinning acceptances: ${err instanceof Error ? err.message : String(err)}`);
      }
      try {
        for (const line of await restartReviews(ctx)) log(line);
      } catch (err) {
        log(`pass ${passId}: stopped restarting reviews: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const wanted = options.stages ?? STAGES.map((s) => s.name);
    const planned: StagePlan[] = [];
    // Pull requests a stage failed on: it said nothing about them, which is not the same as having
    // nothing to say, so their label and comment stay as they are.
    const unplanned = new Set<number>();
    const paused = readPauses(slug);
    const { policy } = ctx;
    /** Report a paused stage as not run; false when the operator has not paused it. */
    const skipPaused = (name: PassStage, rungText: () => string): boolean => {
      const pause = paused[name];
      if (!pause) { noteStage(name); return false; }
      const note = `stage paused by operator ${pause.by} since ${pause.at}; nothing dispatched from it`;
      log(`pass ${passId}: ${name} ${note}`);
      taken.push({ stage: name, rung: rungText(), counts: { queue: 0, dispatched: 0, produced: 0, blocked: 0, waiting: 0 }, items: [], notes: [note], notRun: true });
      return true;
    };
    for (const { name, rung: rungName } of STAGES) {
      if (!wanted.includes(name)) continue;
      // A stage is planned once a slot is free and every run planned before it has one,
      // so what it reads already shows what the stages before it did with the slots they had.
      await queue.whenPlannable();
      if (deps.signal?.aborted) {
        log(`pass ${passId}: asked to stop; ${name} and the stages after it were not started`);
        break;
      }
      if (skipPaused(name, () => { const r = rung(policy, rungName); return `${r.number} ${r.name}`; })) continue;
      try {
        const plan = await take(ctx, () => PLANNERS[name](ctx!));
        planned.push(plan);
        for (const n of plan.unplanned ?? []) unplanned.add(n);
      } catch (err) {
        if (SPEAKS_FOR_PULLS.has(name)) for (const p of ctx.pulls) unplanned.add(p.number);
        faults.push({ stage: name, kind: 'error', subject: `${name} stage`, detail: 'planning the stage threw', evidence: err instanceof Error ? err.stack ?? err.message : String(err) });
        continue;
      }
    }

    // The improve stage runs on its own, longer interval, or when named.
    await queue.whenPlannable();
    if (!deps.signal?.aborted) {
      try {
        const settings = improveSettings(ctx.policy);
        const wantImprove = options.stages
          ? options.stages.includes('improve')
          : !('missing' in settings) && improveDue(settings, state.lastImprove, startedAt);
        if (wantImprove && !skipPaused('improve', () => '-')) {
          await take(ctx, () => planImprove(ctx!, deps.improve));
          ranImprove = true;
        }
      } catch (err) {
        faults.push({ stage: 'improve', kind: 'error', subject: 'improve stage', detail: 'planning the stage threw', evidence: err instanceof Error ? err.stack ?? err.message : String(err) });
      }
    }

    // Every run the pass started ends before anything is recorded, and then it is
    // recorded in plan order: what a person reads must not depend on which run finished first.
    await queue.drain();
    for (const entry of taken) {
      if (!('items' in entry && 'faults' in entry)) {
        stages.push(entry);
        continue;
      }
      const plan = entry;
      if (!options.dryRun) {
        for (const item of plan.items) {
          const { result } = item;
          plan.faults.push(...(result?.faults ?? []));
          if (item.decision.kind !== 'dispatch' || !(result?.decided || result?.unread)) continue;
          // The status comment gives the reason of a skip that says who moves next, so that is what came of it, not the plan.
          item.decision = result.owner ? { kind: 'skip', reason: result.summary, owner: result.owner } : { kind: 'skip', reason: item.decision.detail };
          if (result.unread) (plan.unread ??= []).push(item.ref);
          // With no status to give it, the pull request keeps the label and the comment it has.
          const pull = /^PR #(\d+)/.exec(item.ref)?.[1];
          if (pull && !result.owner) unplanned.add(Number(pull));
        }
        // After the items have acted: what an operator's label came to is told on the pull request.
        if (!deps.signal?.aborted) await answerAsks(ctx, plan);
      }
      faults.push(...plan.faults);
      stages.push(stageReport(plan));
    }

    // After every stage, because a pull request's status is the strongest thing
    // any of them said about it, and a partial pass saw only part of that.
    const wholePass = !options.stages && !deps.signal?.aborted;
    if (!options.dryRun && wholePass) {
      const known = ctx.pulls.filter((p) => !unplanned.has(p.number));
      try {
        for (const line of await syncStatusLabels(ctx.store, known, ctx.base, planned)) log(line);
      } catch (err) {
        // A label is how the pass is read, not how it acts: failing to write one
        // must not discard the work the pass already did.
        log(`pass ${passId}: status labels not written: ${err instanceof Error ? err.message : String(err)}`);
      }
      // Explanation of the label, never a precondition for it: a comment that cannot be written costs
      // the comment for this pass and no more.
      try {
        for (const line of await syncStatusComments(ctx.store, known, ctx.base, planned, startedAt, passId, account!)) log(line);
      } catch (err) {
        log(`pass ${passId}: status comments not written: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  if (ctx) {
    if (!options.dryRun && !deps.signal?.aborted) await recheckRuntimes(ctx, state.faults);
    faults.push(...runtimeFaults(ctx));
  }

  // A pass cut short by a stop request is not evidence about the stages: the items
  // it did not start would read as a stall, and a process killed by the stop as an
  // error. It keeps the streaks it found and reports only breaches, which are real
  // whenever they are seen.
  const stopped = deps.signal?.aborted === true;
  const counted = classify(stages, faults, state.streaks, ready && !stopped ? stallAfter : Number.POSITIVE_INFINITY, options.dryRun);
  const { classification, stalls } = counted;
  const because = stopped ? `stopped early by request — ${counted.because}` : counted.because;
  const streaks = stopped ? state.streaks : counted.streaks;
  faults.push(...stalls);
  const reportable = stopped ? faults.filter((f) => f.kind === 'breach') : faults;
  if (stopped) log(`pass ${passId}: stopped early; stall streaks kept as they were and ${faults.length - reportable.length} fault(s) from the stop not reported`);
  const report: PassReport = {
    passId, repo: slug, dryRun: options.dryRun, startedAt: startedAt.toISOString(), endedAt: now().toISOString(),
    // A pass that cannot read its policy has work it cannot see; that is not idle.
    classification: ready ? classification : 'stalled', because: ready ? because : `the pass could not start: ${faults[0]?.evidence ?? 'unknown'}`,
    stages, faults,
  };

  log(renderPassLog(report));

  if (!options.dryRun) {
    const next: LoopState = {
      ...state, faults: { ...state.faults }, passes: state.passes + 1, streaks, lastPass: report,
      ...(ranImprove ? { lastImprove: startedAt.toISOString() } : {}),
      ...(ctx ? { missingGrants: missingGrants(ctx, grantsMet(stages), (state.missingGrants ?? []).filter((g) => configuredStage(ctx!, g.stage))) } : {}),
    };
    const at = report.endedAt;
    try {
      const faultLabels = statusHome ? [statusHome] : [];
      const isCompletePass = !options.stages && !stopped;
      for (const line of await reportFaults(deps.store, next, reportable, passId, at, faultLabels, isCompletePass, account, (f) => readFault(f, stages, ctx !== undefined, (stage) => ctx !== undefined && configuredStage(ctx, stage)), (probe) => showsRepaired(ctx, probe))) log(line);
    } catch (err) {
      log(`supervisor: could not report faults: ${err instanceof Error ? err.message : String(err)}`);
    }
    let notice: string | undefined;
    if (ctx && deps.notify) {
      try {
        const known = new Set(Object.values(state.faults).map((f) => f.issue));
        const newFaults = Object.values(next.faults).filter((f) => !known.has(f.issue)).map((f) => ({ issue: f.issue, title: f.title }));
        const t = transition(state.needsYou, await needsYouNow(ctx, deps.notify.snapshots), newFaults);
        next.needsYou = t.remember;
        notice = t.reason;
      } catch (err) {
        // Without a fresh read the pass cannot tell a transition, so it keeps what it knew and says nothing.
        log(`notify: could not read what needs you: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    pruneUnsent(unsentDir(slug));
    let tracking: number | undefined;
    try {
      if (ctx && statusHome) {
        tracking = ctx.rules.trackingIssue(ctx.issues, statusHome).number;
        const mention = notice && deps.notify?.mention ? `@${deps.notify.mention} — ${notice}` : undefined;
        const id = await postStatus(deps.store, tracking, renderStatus(report, next, tracking, mention, listUnsent(unsentDir(slug))), account!);
        log(`supervisor: status comment ${id} on #${tracking} updated${mention ? `, mentioning @${deps.notify!.mention}` : ''}`);
      }
    } catch (err) {
      log(`supervisor: could not update the status comment: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (notice && deps.notify) await deliver(deps.notify.messenger, renderMessage(slug, notice, tracking), log);
    // With no account the pass writes nothing on GitHub, so this message is the only word of it.
    if (account !== undefined) delete next.accountOutageSent;
    else if (deps.notify && !state.accountOutageSent && await deliver(deps.notify.messenger, renderMessage(slug, ACCOUNT_OUTAGE, undefined), log)) next.accountOutageSent = true;
    writeState(next);
    appendPassLog(slug, `${lines.join('\n')}\n\n`);
  }
  return report;
}

/**
 * Plan one stage and act on one item of it, as a pass would.
 *
 * What the console's merge action runs: the stage's own conditions decide, read
 * from GitHub now, and a skipped or blocked item is refused with the stage's own
 * reason. It holds the loop lock, so it never runs beside a pass.
 */
export async function actOnStageItem(deps: PassDeps, stage: StageName, ref: string): Promise<ActResult> {
  let release: (() => void) | undefined;
  let acting = false;
  try {
    const slug = await deps.repo.slug();
    release = acquireLoopLock(slug);
    const lines: string[] = [];
    const ctx = await buildContext(deps, { dryRun: false, stages: [stage] }, {
      slug, passId: newId('act'), startedAt: (deps.now ?? (() => new Date()))(), state: readState(slug), log: (l) => { lines.push(l); deps.log?.(l); },
      account: await resolveLoopAccount(deps.store),
    });
    const plan = await PLANNERS[stage](ctx);
    const item = plan.items.find((i) => i.ref === ref);
    if (!item) throw new StageRefusal(`The ${stage} stage does not list ${ref} in this pass: none of its conditions hold for it.`);
    if (item.decision.kind !== 'dispatch' || !item.act) {
      throw new StageRefusal(`The ${stage} stage passes over ${ref}: ${item.decision.kind === 'dispatch' ? 'nothing to act on' : item.decision.reason}`);
    }
    acting = true;
    const result = await item.act().catch((err: unknown) => {
      if (err instanceof CapacityWait) throw new StageRefusal(`The ${stage} stage could not start ${ref} now: ${err.reason} Try again when one of them ends.`);
      throw err;
    });
    if (!result.produced) throw new StageRefusal(`The ${stage} stage acted on ${ref} and produced nothing: ${result.blocked ?? result.summary}`);
    return result;
  } catch (err) {
    // Nothing is written before the item's own act, so whatever fails until then is a refusal.
    if (acting || err instanceof StageRefusal) throw err;
    throw new StageRefusal(err instanceof Error ? err.message : String(err), { cause: err });
  } finally {
    release?.();
  }
}

/** A stage's own refusal to act on an item, carrying its reason verbatim. */
export class StageRefusal extends Error {
  override readonly name = 'StageRefusal';
}

/** The login the loop posts as, or an error that says the pass cannot trust any marker without it. */
async function resolveLoopAccount(store: Store): Promise<LoopAccount> {
  try {
    return await store.viewerLogin();
  } catch (err) {
    throw new Error(`the GitHub account the loop posts as could not be resolved, so no marker, signature or claim can be trusted and the pass reads none: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function buildContext(
  deps: PassDeps, options: PassOptions,
  meta: { slug: string; passId: string; startedAt: Date; state: LoopState; log: (line: string) => void; account: LoopAccount },
): Promise<PassContext> {
  const { slug } = meta;
  const base = integrationBase(slug);
  await deps.repo.fetch([base]);
  const policyRef = options.policyRef ?? `origin/${base}`;
  if (options.policyRef) await deps.repo.fetch([options.policyRef.replace(/^origin\//, '')]).catch(() => {});
  const policyCommit = await deps.repo.revParse(policyRef);
  const policy = parseStoreConfig(await deps.repo.show(policyRef, STORE_CONFIG_PATH), `${STORE_CONFIG_PATH} at ${policyRef} ${policyCommit}`);
  useMarkerPrefix(policy.protocol.markerPrefix.value);
  const rules = deps.rules ?? await loadQueueRules(deps.repo, policyRef, policy.protocol.markerPrefix.value);
  // Before the first issue is read: from here on nothing in the pass can meet another account's.
  const onlyWorkOf = onlyOwnWork(policy) ? meta.account : undefined;
  const store = onlyWorkOf === undefined ? deps.store : ownWorkOnly(deps.store, onlyWorkOf, (line) => meta.log(`pass ${meta.passId}: ${line}`));
  const baseSha = await deps.repo.revParse(`origin/${base}`);
  const [open, pulls] = await Promise.all([store.listOpenIssues(), store.listOpenPulls()]);
  // The loop's own fault issues are reports to a person, not tickets: shaping or
  // assessing them would have the loop working on its own complaints.
  // An issue another account opened is never one of them, whatever it carries.
  const tickets = open.filter((i) => { const own = loopText(i, meta.account); return !own || parseFaultMarker(own) === undefined; });
  // A ticket whose work merged is done or waiting on a person; working it again
  // would repeat merged work. Only the close step sees it.
  const mergedBy = new Map<number, PullRequest>();
  // A pull request that completes an open ticket merged after that ticket was
  // opened, so the oldest open ticket bounds how far back to look.
  const opened = tickets.map((i) => i.createdAt).filter((d): d is string => typeof d === 'string').sort();
  for (const pr of await store.mergedPulls(base, undefined, opened[0])) {
    for (const n of ticketsNamedBy(pr)) {
      const known = mergedBy.get(n);
      if (!known || Date.parse(pr.mergedAt ?? '') > Date.parse(known.mergedAt ?? '')) mergedBy.set(n, pr);
    }
  }
  const merged = tickets.filter((i) => mergedBy.has(i.number)).map((issue) => ({ issue, pr: mergedBy.get(issue.number)! }));
  const issues = tickets.filter((i) => !mergedBy.has(i.number));
  meta.log(`pass ${meta.passId}: ${slug}, base ${base} at ${baseSha.slice(0, 8)}, policy from ${policy.source}; ${issues.length} open issues to work (${open.length - tickets.length} of the loop's own fault issues and ${merged.length} ticket(s) whose work merged set aside), ${pulls.length} open pull requests`);

  const comments = new Map<number, Promise<Comment[]>>();
  const commits = new Map<number, Promise<PullCommit[]>>();
  const issueCache = new Map<number, Promise<Issue | undefined>>();
  const readiness = new Map<string, Promise<Outcome | undefined>>();
  const readinessAnswers: Array<RuntimeProbe & { outcome: Outcome | undefined }> = [];
  const memo = <K, T>(cache: Map<K, Promise<T>>, n: K, read: () => Promise<T>): Promise<T> => {
    if (!cache.has(n)) cache.set(n, read());
    return cache.get(n)!;
  };
  return {
    passId: meta.passId,
    startedAt: meta.startedAt,
    options,
    slug,
    base,
    baseSha,
    policyRef,
    policy,
    rules,
    repo: deps.repo,
    store,
    ...(onlyWorkOf !== undefined ? { onlyWorkOf } : {}),
    commands: deps.commands,
    issues,
    merged,
    pulls,
    triggerSource: `agentsys-loop:${slug}`,
    stateDir: loopDir(slug),
    comments: (n) => memo(comments, n, () => store.comments(n)),
    loopComments: async (n) => loopTexts(await memo(comments, n, () => store.comments(n)), meta.account),
    // Read past the filter: where other accounts are left out, this is the one question about their comments.
    outsiderCommented: async (n) => (await deps.store.comments(n)).some((c) => c.trusted !== true || (onlyWorkOf !== undefined && !wroteIt(c, onlyWorkOf))),
    commits: (n) => memo(commits, n, () => store.pullCommits(n)),
    issue: (n) => memo(issueCache, n, () => store.issue(n)),
    viewerLogin: () => Promise.resolve(meta.account),
    readiness: (runtime, entry) => memo(readiness, `${runtime}:${entry}`, async () => {
      const outcome = await deps.commands.readiness(runtime, entry);
      readinessAnswers.push({ runtime, entry, outcome });
      return outcome;
    }),
    readinessAnswers,
    forget: (n) => { comments.delete(n); commits.delete(n); issueCache.delete(n); },
    log: meta.log,
  };
}

/** The pass log is rotated past this size, keeping one previous file, so an armed loop cannot fill the disk. */
export const PASS_LOG_MAX_BYTES = 5 * 1024 * 1024;

function appendPassLog(slug: string, text: string): void {
  const path = join(loopDir(slug), 'passes.log');
  mkdirSync(loopDir(slug), { recursive: true });
  try {
    if (statSync(path).size > PASS_LOG_MAX_BYTES) renameSync(path, `${path}.1`);
  } catch { /* no log yet */ }
  appendFileSync(path, text, 'utf8');
}

/** Where a repository's loop keeps what it could not post. */
export const unsentDir = (slug: string): string => join(loopDir(slug), 'unsent');

/** Read the last pass a loop recorded for a repository, for `agentsys status --repo`. */
export function lastPass(slug: string): PassReport | undefined {
  return readState(slug).lastPass;
}

export function passLogTail(slug: string, lines = 200): string {
  try {
    return readFileSync(join(loopDir(slug), 'passes.log'), 'utf8').split('\n').slice(-lines).join('\n');
  } catch {
    return '';
  }
}

/**
 * Turn each `accept-findings` label into a record of which head was accepted.
 *
 * Runs once per real pass, ahead of the stages, so they rely on a marker naming
 * a head. A dry run does not consume the bare label or treat it as merge authority.
 */
async function pinAcceptances(ctx: PassContext): Promise<string[]> {
  const lines: string[] = [];
  for (const pr of ctx.pulls) {
    if (!(pr.labels ?? []).includes(ACCEPT_FINDINGS_LABEL)) continue;
    const head = pr.headRefOid;
    const comments = await ctx.loopComments(pr.number);
    let line = `accepted: PR #${pr.number} findings at ${head.slice(0, 8)}`;
    if (!findingsAcceptedAt(comments, head)) {
      await ctx.store.createComment(pr.number, loopComment({ text: [
        `The findings standing against \`${head.slice(0, 8)}\` are accepted, on the \`${ACCEPT_FINDINGS_LABEL}\` label.`,
        'They no longer hold this pull request back. A push past this head puts it back under review.',
      ], closing: [renderAcceptedMarker(head)], signature: `${LOOP_SIGNATURE} in pass ${ctx.passId}` }), AT_ONCE);
    } else {
      try {
        await answerOnce(ctx, pr.number, ACCEPT_FINDINGS_LABEL, answerKey('accepted', head),
          `The findings standing against \`${short(head)}\` were already accepted, so the \`${ACCEPT_FINDINGS_LABEL}\` label changes nothing. It has been taken back.`);
      } catch (err) {
        // Left on and tried again next pass; an answer that cannot be written must not strand the pull requests after it.
        lines.push(`accepted: PR #${pr.number} not answered this pass: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      line = `accepted: PR #${pr.number} findings at ${head.slice(0, 8)} were already accepted; the label was taken back`;
    }
    await ctx.store.removeLabel(onPull(pr.number), ACCEPT_FINDINGS_LABEL);
    ctx.forget(pr.number);
    lines.push(line);
  }
  return lines;
}

/**
 * Turn each `review-again` label into a record of where that pull request's review count starts over.
 *
 * Runs once per real pass, ahead of the stages, so the review stage reads the restart as a
 * marker. The count lives in the loop's run records and the status labels are recomputed on every
 * pass, so a person could not bring a pull request back by clearing `loop:needs-human`. A dry run
 * leaves the label where it is and posts nothing.
 */
async function restartReviews(ctx: PassContext): Promise<string[]> {
  const lines: string[] = [];
  const rules = outsideReviewRules(ctx.policy);
  /** Tell the operator why the label did nothing, then take it back: nothing here will ever change that. */
  const refuse = async (pr: PullRequest, why: string, line: string): Promise<void> => {
    try {
      await answerOnce(ctx, pr.number, REVIEW_AGAIN_LABEL, answerKey('refused', why),
        `${why} The \`${REVIEW_AGAIN_LABEL}\` label has been taken back.`);
    } catch (err) {
      lines.push(`review-again: PR #${pr.number} not answered this pass: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    await ctx.store.removeLabel(onPull(pr.number), REVIEW_AGAIN_LABEL);
    ctx.forget(pr.number);
    lines.push(line);
  };
  for (const pr of ctx.pulls) {
    if (!(pr.labels ?? []).includes(REVIEW_AGAIN_LABEL)) continue;
    if (pr.baseRefName !== ctx.base) {
      await refuse(pr, `\`${REVIEW_AGAIN_LABEL}\` does nothing here: this pull request targets \`${pr.baseRefName}\`, and this loop reviews only pull requests against \`${ctx.base}\`.`,
        `review-again: PR #${pr.number} targets ${pr.baseRefName}, not ${ctx.base}; the label was taken back`);
      continue;
    }
    if (ticketOf(pr) !== undefined) {
      await refuse(pr, `\`${REVIEW_AGAIN_LABEL}\` is not needed here: the loop opened this pull request, so no review limit applies to it.`,
        `review-again: PR #${pr.number} is a pull request the loop opened, so no review limit applies; the label was taken back`);
      continue;
    }
    const head = pr.headRefOid;
    const counted = ctx.commands.reviewsRun(ctx.slug, pr.number).length;
    const standing = newestReviewRestart(await ctx.loopComments(pr.number));
    let line = `review-again: PR #${pr.number} reviews restart at ${short(head)}; up to ${rules.reviews} more`;
    // A restart already stands at this count when nothing has been reviewed since it.
    if (standing?.counted !== counted) {
      await ctx.store.createComment(pr.number, loopComment({ text: [
        `Reviews of this pull request start counting again from \`${short(head)}\`, on the \`${REVIEW_AGAIN_LABEL}\` label.`,
        `The loop reviews it up to ${rules.reviews} more times, each once its newest commit is ${rules.quietMinutes} minutes old, and then leaves it for a person again.`,
      ], closing: [renderReviewAgainMarker({ head, counted })], signature: `${LOOP_SIGNATURE} in pass ${ctx.passId}` }), AT_ONCE);
    } else {
      try {
        await answerOnce(ctx, pr.number, REVIEW_AGAIN_LABEL, answerKey('standing', standing.head, counted),
          `Reviews of this pull request already start counting again from \`${short(standing.head)}\`, and the loop has run none since, so there is nothing to restart. The \`${REVIEW_AGAIN_LABEL}\` label has been taken back.`);
      } catch (err) {
        lines.push(`review-again: PR #${pr.number} not answered this pass: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      line = `review-again: PR #${pr.number} reviews already restart at ${short(standing.head)}; nothing to restart, the label was taken back`;
    }
    await ctx.store.removeLabel(onPull(pr.number), REVIEW_AGAIN_LABEL);
    ctx.forget(pr.number);
    lines.push(line);
  }
  return lines;
}
