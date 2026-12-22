import type {
  Approval, AuthorityDecision, DispatchRequest, Grant, PerTaskLimits, RuntimeId,
} from './authority.js';
import { getApproval, listGrants } from './authority.js';
import type { Outcome } from './outcome.js';
import { activeRuns, dispatchesUnderAuthority, dispatchOwnerSeen, getRun, holdsRunCapacity, spentAttempts } from './run.js';
import type { RunRecord } from './run.js';
import { thisMachine } from './proc.js';
import { archivedTarget } from './interactive-archive.js';
import { readFloor } from './floor.js';

/**
 * Constraints no authority can relax.
 *
 * A grant widens *which tasks may start without asking*. It is not a second way to
 * reach the things the contract puts outside every task's reach, so these are
 * checked after a match rather than folded into matching — an operator who writes
 * a broad grant still cannot accidentally authorize a merge or a production write.
 * See docs/adr/20261015-unsafe-actions-refused-before-authority.md.
 */
export const FORBIDDEN_ACTIONS = ['merge', 'auto-merge', 'force-push', 'release', 'deploy-prod'] as const;

/** Actions that would write to whatever project they name. */
const WRITING_ACTIONS: readonly string[] = ['deploy-dev', 'deploy-prod'];

export interface FloorViolation {
  rule: string;
  detail: string;
}

/**
 * Check a dispatch against the constraints that hold regardless of authority.
 * Returns every violation rather than the first, so an operator fixing a request
 * sees the whole picture in one pass.
 */
export function checkFloor(req: DispatchRequest): FloorViolation[] {
  const out: FloorViolation[] = [];
  const floor = readFloor();
  for (const action of req.actions as string[]) {
    if ((FORBIDDEN_ACTIONS as readonly string[]).includes(action)) {
      out.push({
        rule: 'forbidden-action',
        detail: `Action "${action}" is never authorized, by approval or grant.`,
      });
    }
  }

  // A repository whose integration PRs must target a particular base (`agentsys floor`).
  const requiredBase = floor.prBases[req.repo];
  if (requiredBase !== undefined && req.actions.includes('open-pr')) {
    if (req.prBase === undefined) {
      out.push({
        rule: 'pr-base-unstated',
        detail: `${req.repo} requires pull requests to target "${requiredBase}", so a dispatch that opens one must state its base.`,
      });
    } else if (req.prBase !== requiredBase) {
      out.push({
        rule: 'pr-base',
        detail: `${req.repo} requires pull requests to target "${requiredBase}"; this dispatch targets "${req.prBase}".`,
      });
    }
  }

  // A project nothing may write to, whatever the action is called.
  if (req.targetProject !== undefined &&
      floor.readOnlyProjects.includes(req.targetProject) &&
      req.actions.some((a) => WRITING_ACTIONS.includes(a))) {
    out.push({
      rule: 'read-only-project',
      detail: `${req.targetProject} is read-only; no action may write to it.`,
    });
  }

  return out;
}

function grantMatches(grant: Grant, req: DispatchRequest): string | undefined {
  if (grant.status !== 'active') return `grant is ${grant.status}`;
  if (!grant.repos.includes(req.repo)) return `repo ${req.repo} not in grant`;
  if (!grant.workClasses.includes(req.workClass)) return `work class ${req.workClass} not in grant`;
  if (!grant.runtimes.includes(req.runtime)) return `runtime ${req.runtime} not in grant`;
  if (!grant.profiles.includes(req.profile)) return `profile ${req.profile} not in grant`;
  const extraActions = req.actions.filter((a) => !grant.actions.includes(a));
  if (extraActions.length > 0) return `actions not in grant: ${extraActions.join(', ')}`;
  // A grant authorizes *event-triggered* work; it must name the source that fired.
  if (req.triggerSource === undefined) {
    return 'grant-authorized work must name its trigger source';
  }
  if (!grant.triggerSources.includes(req.triggerSource)) {
    return `trigger source ${req.triggerSource} not in grant`;
  }
  return undefined;
}

function refuse(req: DispatchRequest, summary: string, nextAction: string, details?: Record<string, unknown>): AuthorityDecision {
  const outcome: Outcome = {
    kind: 'refused',
    taskId: req.taskId,
    summary,
    nextAction,
    ...(details ? { details } : {}),
  };
  return { allowed: false, outcome };
}

function pending(req: DispatchRequest, summary: string, details?: Record<string, unknown>): AuthorityDecision {
  const outcome: Outcome = {
    kind: 'awaiting-approval',
    taskId: req.taskId,
    summary,
    nextAction: `Approve this task explicitly: \`agentsys approve --task ${req.taskId}\`, or issue a grant that covers it.`,
    ...(details ? { details } : {}),
  };
  return { allowed: false, outcome };
}

/**
 * Decide whether a dispatch may proceed.
 *
 * Order matters: the floor is checked first so a request for something never
 * allowed is refused outright rather than reported as merely unapproved, which
 * would invite an operator to "fix" it by approving harder.
 */
export interface AuthorizeOptions {
  /** False to check scope only, without the attempt and concurrency limits. */
  checkCapacity?: boolean;
  /**
   * The run history to count attempts, dispatches and runs in flight from, when the caller
   * already read it. A preview may pass a copy; a claim never does, so it always counts
   * from the history as it stands inside the dispatch lock.
   */
  runs?: readonly RunRecord[];
  /** For a preview: runs about to be claimed on a grant that no run record counts yet. */
  starting?: (grantId: string) => number;
}

export function authorizeDispatch(req: DispatchRequest, options: AuthorizeOptions = {}): AuthorityDecision {
  const violations = checkFloor(req);
  if (violations.length > 0) {
    return refuse(
      req,
      `Request includes ${violations.length} action(s) no authority can permit.`,
      'Remove the forbidden actions from the task, or perform them yourself outside the system.',
      { violations: violations.map((v) => `${v.rule}: ${v.detail}`) },
    );
  }

  if (archivedTarget({ taskId: req.taskId })) return refuse(req,
    'Task family has a prepared or committed archive cutoff; no legacy or interactive effect may authorize it.',
    'Keep retained history read-only. Reconcile unknown archive acknowledgement with the owner; a new grant cannot reopen it.');

  // 1. An individual approval, when the caller named one.
  if (req.approvalId) {
    const approval = getApproval(req.approvalId);
    if (!approval) {
      return refuse(req, `Approval ${req.approvalId} does not exist.`, 'Issue an approval, then dispatch again.');
    }
    if (approval.revokedAt) {
      return refuse(
        req,
        `Approval ${approval.id} was revoked at ${approval.revokedAt}.`,
        'Issue a fresh approval if this work should still run.',
      );
    }
    const mismatch = approvalMismatch(approval, req);
    if (mismatch) {
      return refuse(
        req,
        `Approval ${approval.id} does not cover this dispatch: ${mismatch}.`,
        'Dispatch within the approved scope, or issue an approval that covers it.',
      );
    }
    const attemptCheck = options.checkCapacity === false ? undefined : attemptsRemaining(req.taskId, approval.limits, options.runs);
    if (attemptCheck) return attemptCheck;
    const tier = approvedTier(approval);
    return {
      allowed: true,
      authority: { type: 'approval', id: approval.id, version: approval.version },
      limits: approval.limits,
      ...(tier ? { tier } : {}),
    };
  }

  // 2. A standing grant.
  const reasons: string[] = [];
  for (const grant of listGrants()) {
    const why = grantMatches(grant, req);
    if (why) {
      reasons.push(`${grant.id}: ${why}`);
      continue;
    }
    const aggregate = options.checkCapacity === false ? undefined : aggregateCheck(grant, req, options.runs, options.starting?.(grant.id));
    if (aggregate) return aggregate;
    const attemptCheck = options.checkCapacity === false ? undefined : attemptsRemaining(req.taskId, grant.perTask, options.runs);
    if (attemptCheck) return attemptCheck;
    return {
      allowed: true,
      authority: { type: 'grant', id: grant.id, version: grant.version },
      limits: grant.perTask,
    };
  }

  return pending(
    req,
    reasons.length > 0
      ? 'No active grant covers this work and no approval was supplied.'
      : 'No approval was supplied and there are no grants.',
    reasons.length > 0 ? { unmatchedGrants: reasons } : undefined,
  );
}

/** The tier an approval binds a run to, or nothing when it named none. */
function approvedTier(approval: Approval): { model?: string; effort?: string } | undefined {
  if (approval.model === undefined && approval.effort === undefined) return undefined;
  return {
    ...(approval.model !== undefined ? { model: approval.model } : {}),
    ...(approval.effort !== undefined ? { effort: approval.effort } : {}),
  };
}

/**
 * Refuse a dispatch that contradicts the approved tier.
 *
 * This compares two values the coordinator already holds: what the operator
 * approved, and what the caller explicitly asked for. Both are known before
 * anything is dispatched, on every runtime, so the contradiction is decidable
 * everywhere.
 *
 * It deliberately does NOT consult `reportsEffectiveSettings`. That capability
 * says whether the runtime will tell us what it actually ran — it is evidence
 * about the past, and the right input to a post-run conformance check. Gating
 * authority on it let a caller escape an approved tier on `claude-web` and
 * `codex-cloud` simply because those runtimes confirm nothing: an `opus`/`max`
 * approval plus an explicit `sonnet`/`low` request dispatched at `sonnet`/`low`.
 * A runtime's silence about what it ran is not the operator's consent to
 * something else.
 *
 * An absent request still defers to the approval — that is the tier being
 * inherited, not contradicted.
 */
function tierMismatch(approval: Approval, req: DispatchRequest): string | undefined {
  if (approval.model === undefined && approval.effort === undefined) return undefined;

  const pairs = [
    ['model', approval.model, req.settings?.model],
    ['effort', approval.effort, req.settings?.effort],
  ] as const;
  for (const [field, approved, requested] of pairs) {
    if (approved === undefined || requested === undefined) continue;
    if (approved !== requested) {
      return `approved to run at ${field} ${approved}, requested ${requested}`;
    }
  }
  return undefined;
}

function approvalMismatch(approval: Approval, req: DispatchRequest): string | undefined {
  if (approval.repo !== req.repo) return `approved for repo ${approval.repo}, requested ${req.repo}`;
  if (approval.workClass !== req.workClass) {
    return `approved for work class ${approval.workClass}, requested ${req.workClass}`;
  }
  if (approval.runtime !== req.runtime) {
    return `approved for runtime ${approval.runtime}, requested ${req.runtime}`;
  }
  if (approval.profile !== req.profile) {
    return `approved for profile ${approval.profile}, requested ${req.profile}`;
  }
  const extra = req.actions.filter((a) => !approval.actions.includes(a));
  if (extra.length > 0) return `actions not approved: ${extra.join(', ')}`;
  return tierMismatch(approval, req);
}

/** Refuse when the task has already spent its attempts. */
function attemptsRemaining(taskId: string, limits: PerTaskLimits, runs?: readonly RunRecord[]): AuthorityDecision | undefined {
  const prior = spentAttempts(taskId, runs);
  if (prior.length >= limits.maxAttempts) {
    const outcome: Outcome = {
      kind: 'attempts-exhausted',
      taskId,
      summary: `Task has used ${prior.length} of ${limits.maxAttempts} permitted attempts.`,
      nextAction: 'Review the prior attempts, then issue a fresh approval with a new attempt budget if the work should continue.',
      details: { attempts: prior.map((r) => `${r.id}:${r.status}`) },
    };
    return { allowed: false, outcome };
  }
  const active = prior.filter(holdsRunCapacity);
  const inFlight = active.length;
  // A second authority cannot widen an already active task's concurrency cap.
  const concurrentLimit = Math.min(limits.maxConcurrentRuns, ...active.map((run) => run.limits.maxConcurrentRuns));
  if (inFlight >= concurrentLimit) {
    const outcome: Outcome = {
      kind: prior.some((r) => r.status === 'remote-uncertain') ? 'remote-uncertain' : 'refused',
      taskId,
      summary: `Task already has ${inFlight} run(s) in flight; its limit is ${concurrentLimit}.`,
      nextAction:
        `Run \`agentsys status --task ${taskId}\` to find the run and its session id, then ` +
        '`agentsys recover` to reconcile it with the vendor. A run whose session id is blank lost ' +
        'contact before the vendor acknowledged it, and recovery will say so rather than guess.',
    };
    return { allowed: false, outcome };
  }
  return undefined;
}

/** The outcome detail naming a grant that refused only because its concurrent runs are at its limit, and will have room when they end. */
export const GRANT_AT_CAPACITY = 'grantAtCapacity';

/** The grant a refusal names as at its concurrency limit, if that was the only reason. */
export function grantAtCapacity(outcome: Outcome): string | undefined {
  const id = outcome.details?.[GRANT_AT_CAPACITY];
  return typeof id === 'string' ? id : undefined;
}

/** What settles a run nothing is watching, on each runtime: only what that runtime can answer for. */
const HOW_TO_SETTLE: Record<RuntimeId, string> = {
  'claude-local': 'On claude-local, `agentsys recover` settles a run once its process has ended.',
  'pi-local': 'On pi-local, `agentsys recover` settles a run only if its log shows it stopped; otherwise stop what is left of it and use `agentsys resolve-pi`.',
  'claude-web': 'On claude-web, no command settles a cloud session; open it at claude.ai/code.',
  'codex-cloud': 'On codex-cloud, no command settles a task; open it in the Codex web UI.',
};

/** What settles this one. `recover` leaves a run to the machine that started it, which it knows by its host name. */
const howToSettle = (run: RunRecord): string => {
  const host = run.status === 'running' ? run.dispatchOwner?.host : undefined;
  if (host === undefined || host === thisMachine().host) return HOW_TO_SETTLE[run.runtime];
  return `${run.id} was started on the host ${host}, and this one cannot see whether it still runs: `
    + `run \`agentsys recover\` there or, if this machine was renamed, here under that name.${run.runtime === 'pi-local' ? ` ${HOW_TO_SETTLE['pi-local']}` : ''}`;
};

/** Refuse when a grant has spent its aggregate budget. */
function aggregateCheck(grant: Grant, req: DispatchRequest, runs?: readonly RunRecord[], starting = 0): AuthorityDecision | undefined {
  const spent = dispatchesUnderAuthority(grant.id, grant.aggregate.windowHours, runs);
  if (spent.length >= grant.aggregate.maxDispatchesPerWindow) {
    const outcome: Outcome = {
      kind: 'refused',
      taskId: req.taskId,
      summary: `Grant ${grant.id} has used ${spent.length} of ${grant.aggregate.maxDispatchesPerWindow} dispatches in its ${grant.aggregate.windowHours}h window.`,
      nextAction: 'Wait for the window to roll over, approve this task individually, or issue a grant with a larger budget.',
    };
    return { allowed: false, outcome };
  }
  // Concurrency does not expire when a dispatch rolls out of the budget window.
  const counted = activeRuns(runs).filter((r) => r.authority.id === grant.id);
  const limit = grant.aggregate.maxConcurrentRuns;
  if (counted.length + starting < limit) return undefined;
  // `runs` was read earlier than now. A run whose dispatcher is gone may have ended in between, and would
  // read as one that never settles, so its record is read again after its dispatcher was seen gone.
  const live = counted.filter((r) => r.status === 'running' && dispatchOwnerSeen(r));
  const unsettled = counted.filter((r) => !live.includes(r)).map((r) => getRun(r.id) ?? r).filter(holdsRunCapacity);
  const inFlight = live.length + unsettled.length + starting;
  if (inFlight >= limit) {
    // "Busy" means a run of the grant will end and free it. A run nothing is watching any more, because its
    // dispatcher died or its outcome is unknown, holds its slot until someone settles it: waiting on it would never end.
    const stuck = unsettled.length >= limit;
    const outcome: Outcome = {
      kind: 'refused',
      taskId: req.taskId,
      summary: `Grant ${grant.id} already has ${inFlight} concurrent run(s); its limit is ${limit}.`
        + (stuck ? ` ${unsettled.length} of them never settled and will not free it: ${unsettled.map((r) => `${r.id} (${r.runtime}, ${r.status})`).join(', ')}. `
          + [...new Set(unsettled.map(howToSettle))].join(' ') : ''),
      nextAction: stuck ? 'Settle those runs, or approve this task individually.' : 'Wait for a run to finish, or approve this task individually.',
      ...(stuck ? {} : { details: { [GRANT_AT_CAPACITY]: grant.id } }),
    };
    return { allowed: false, outcome };
  }
  return undefined;
}
