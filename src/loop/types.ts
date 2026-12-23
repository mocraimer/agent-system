import type { AuthorityDecision, DispatchRequest, RuntimeId } from '../core/authority.js';
import type { Outcome } from '../core/outcome.js';
import type { UsageEstimate, WindowVerdict } from '../core/admission.js';
import type { DispatchCommandResult, DispatchTaskInput } from '../commands.js';
import type { LoopRecord, RepairInput, ReviewInput } from '../eval/scorecard.js';
import type { Repo } from './git.js';
import type { Comment, Issue, PullCommit, PullRequest, Store } from './github.js';
import type { StatusLabel } from './labels.js';
import type { LoopAccount, LoopText } from './markers.js';
import type { LoopPolicy, ResolvedStopLine, Rung } from './policy.js';
import type { QueueRules } from './queues.js';
import type { BlockCause } from './causes.js';

/** The stages of a pass, in order, each named for the rung it moves work to. */
export const STAGES = [
  { name: 'shape', rung: 'proposal' },
  { name: 'assess', rung: 'granted' },
  { name: 'sweep', rung: 'pr-open' },
  { name: 'review', rung: 'reviewed' },
  { name: 'fix', rung: 'clean' },
  { name: 'merge', rung: 'dev' },
  { name: 'close', rung: 'dev' },
  { name: 'release', rung: 'release' },
  { name: 'verify', rung: 'verified' },
] as const;

export type StageName = typeof STAGES[number]['name'];

/** A stage a pass can run: one of the ladder's, or the improve stage, which moves no work up a rung. */
export type PassStage = StageName | 'improve';

/** Every stage a pass can run, and so every stage the operator can name or pause. */
export const PASS_STAGES: readonly PassStage[] = [...STAGES.map((s) => s.name), 'improve'];

export const isPassStage = (name: string): name is PassStage => (PASS_STAGES as readonly string[]).includes(name);

export type Decision =
  | { kind: 'dispatch'; detail: string }
  /**
   * `owner` is set where the skip settles who moves next — the loop having
   * exhausted what it may do here, or a pull request it never acts on. A skip
   * meaning only "this stage had nothing to do" leaves it unset, because a
   * later stage may still act on the same item.
   */
  | { kind: 'skip'; reason: string; owner?: StatusLabel }
  | ({ kind: 'blocked'; reason: string; causes?: BlockCause[] } & HeldBy);

/**
 * The runtimes that could not start and that a blocked item waits on. Set where
 * readiness refused an option, at planning and at dispatch alike, so the stall rule
 * never has to read it back out of a reason's words. One is enough to hold an item:
 * once that runtime starts again the item either runs or waits for a reason of its own.
 */
export interface HeldBy {
  heldBy?: RuntimeId[];
}

export type FaultKind = 'breach' | 'stalled' | 'error';

export interface Fault {
  /**
   * `setup` when the pass failed before any stage could run; `runtime` when a
   * runtime the pass needed could not start, whichever stages it held up.
   */
  stage: PassStage | 'setup' | 'runtime';
  kind: FaultKind;
  /** What the fault is about: `PR #679`, `#655`, or the stage itself. */
  subject: string;
  /** One line: what is wrong. */
  detail: string;
  /** The evidence a person needs to check it. */
  evidence: string;
  /** For a runtime fault, the readiness question the runtime failed: a later pass asks the same one. */
  probe?: RuntimeProbe;
  /** For a stall, where its cause was seen this pass. */
  seenOn?: Sighting[];
}

/** Where a stall's cause was seen: an item, and the runtime of the option it held back where it has one. */
export interface Sighting {
  item: string;
  runtime?: RuntimeId;
}

export interface RuntimeProbe {
  runtime: RuntimeId;
  entry: 'skill' | 'review-pr' | 'prompt';
}

export interface ActResult extends HeldBy {
  produced: boolean;
  summary: string;
  /** Set when the item could not be acted on after all, with why. */
  blocked?: string;
  /** What blocked each option the item tried, keyed for the stall rule. */
  causes?: BlockCause[];
  /** It never started: every option it could run on waits for a grant's free slot. */
  waiting?: boolean;
  faults?: Fault[];
  /** Nothing is left for the pass to do, so it reads the item as skipped: a person decided it while it waited or while a run worked on it, or only a person can move it on. */
  decided?: true;
  /** With `decided`, the status the pull request has now. */
  owner?: StatusLabel;
  /** GitHub did not say whether the item still stands, so nothing started: skipped, and no evidence about the stage. */
  unread?: true;
}

/**
 * A completed review run whose result the loop has not recorded, with what it left behind: what the
 * loop needs to record it when the run's own pass lost it.
 */
export interface RetainedReview {
  runId: string;
  taskId: string;
  startedAt: string;
  /** When the runtime finished, or the closest time the run record holds. */
  endedAt: string;
  runtime: RuntimeId;
  model: string;
  effort: string;
  /** The model the runtime reported running, where it reported one. */
  observedModel?: string;
  independent?: boolean;
  sessionId?: string;
  /** The run's final reply, or the file it wrote; absent when it retained neither. */
  reply?: string;
  /** The result token stored when it was dispatched; absent for a run made before tokens. */
  token?: string;
}

/** The head and description a review was given. */
export interface ReviewedState {
  head: string;
  bodyDigest?: string;
}

/**
 * An operator label this item answers. The planner states it and a real pass owes the operator
 * an answer on the pull request itself, since a reason kept in the pass log is one they never see.
 */
export interface OperatorAsk {
  label: string;
  /** The comment of theirs the label points at, where one was waiting. */
  comment?: number;
  /** Set where the reason cannot change, so the label is taken back with the answer rather than left standing. */
  final?: boolean;
  /** Why the label itself carries nothing out, answered even where the item goes on to do other work. */
  declined?: string;
}

export interface Item {
  /** `#123` or `PR #456`. */
  ref: string;
  /** Present when the pull request carries an operator label this item is the loop's answer to. */
  ask?: OperatorAsk;
  stopLine?: ResolvedStopLine;
  decision: Decision;
  /** Present on dispatch decisions; a dry run never calls it. */
  act?: () => Promise<ActResult>;
  result?: ActResult;
}

export interface StagePlan {
  stage: PassStage;
  /** The rung the stage moves work to; the improve stage has none. */
  rung?: Rung;
  items: Item[];
  notes: string[];
  faults: Fault[];
  /** Pull requests the stage failed on before it could say anything about them. */
  unplanned?: number[];
  /** Items the stage held back because it could not read something about them, by ref. */
  unread?: string[];
}

/** The coordinator paths a pass uses, injectable so a test drives them with fakes. */
export interface LoopCommands {
  dispatch(input: DispatchTaskInput): Promise<DispatchCommandResult>;
  authorize(req: DispatchRequest): AuthorityDecision;
  readiness(runtime: RuntimeId, entry?: 'skill' | 'review-pr' | 'prompt'): Promise<Outcome | undefined>;
  /**
   * Whether admission would let this run through now, without reserving anything,
   * with the window verdicts it decided on when it read usage at all.
   */
  admissionPreview(runtime: RuntimeId, taskId: string, estimate: UsageEstimate): Promise<{ admitted: boolean; reason?: string; windows?: WindowVerdict[] }>;
  /** Settle runs whose process ended while the coordinator was not watching. */
  recover(): Promise<void>;
  /** A run of this task is going and its dispatcher is alive to end it. */
  inFlight(taskId: string): boolean;
  /** A run of this task is recorded as running and its dispatcher is gone, so it never ends by itself. */
  lostRun(taskId: string): boolean;
  /**
   * Whether the loop itself posted this comment, by its own scorecard records
   * rather than by anything in the comment's text, which anyone can type.
   */
  wroteComment(commentId: number): boolean;
  /**
   * What the loop has run a review of on this pull request, oldest first: each head and
   * description pair once, whether a commit or a description edit started the review.
   * Read from the run store rather than from the comments, so a review whose result
   * went unrecorded because the head moved under it still counts. A run from before the
   * description was recorded has none.
   */
  reviewsRun(repo: string, pr: number): ReviewedState[];
  /**
   * The completed review runs of this pull request at exactly this head and description whose result
   * was never recorded, oldest first, with their retained replies. "Recorded" is read from each run's
   * own record, so it survives a restart, a description edited and put back, and a deleted comment. A
   * run older than one already recorded here is left out: taking it up again would answer a request
   * for a fresh review with an old one.
   */
  retainedReviews(repo: string, pr: number, at: Required<ReviewedState>): RetainedReview[];
  /**
   * What this task has spent, from its own runs and never from why authority refused it: a full grant
   * refuses before it counts attempts. `permitted` is the limit of the authority that covers the task
   * now, or of its newest run where none does. `unconfirmed` says a run of it may still be going with
   * nothing left to end it, so a person has to settle it.
   */
  attempts(req: DispatchRequest): { used: number; permitted?: number; unconfirmed: boolean };
  /** A completed fix attested by the operator, requiring a newer review at the same head. */
  attestedDescription(repo: string, pr: number, head: string): { reviewCommentAtAttestation?: number; round?: number; bodyDigest?: string } | undefined;
  /** `runId` names the run the record is about; without it, it is the task's latest. */
  recordLoop(taskId: string, record: Partial<LoopRecord> & Pick<LoopRecord, 'stage' | 'item' | 'workType'>, runId?: string): void;
  recordReview(taskId: string, input: ReviewInput): void;
  recordRepair(taskId: string, input: RepairInput): void;
  /** Run a verification command; never a model. */
  exec(command: string, args: string[], options: { cwd: string; timeoutMs: number; env?: Record<string, string> }): Promise<{ code: number | null; stdout: string; stderr: string }>;
}

export interface PassOptions {
  dryRun: boolean;
  /** Read policy and queue rules here instead of the base branch, to try a policy change before it lands. */
  policyRef?: string;
  /** Run only these stages. */
  stages?: PassStage[];
  /** A release pull request the operator names for the verify stage, bypassing the stop-line gate. */
  releasePr?: number;
  /** An operator-prepared worktree of the deployed commit, holding the env files `deployed` release checks need. */
  e2eWorktree?: string;
}

/** Everything a stage reads, fetched once per pass. */
export interface PassContext {
  passId: string;
  startedAt: Date;
  options: PassOptions;
  slug: string;
  base: string;
  baseSha: string;
  policyRef: string;
  policy: LoopPolicy;
  rules: QueueRules;
  repo: Repo;
  store: Store;
  commands: LoopCommands;
  /** Open tickets the loop may work: its own fault issues and tickets whose work has merged are set aside. */
  issues: Issue[];
  /** Open tickets whose work has merged into the base branch, with the pull request that merged it. */
  merged: Array<{ issue: Issue; pr: PullRequest }>;
  pulls: PullRequest[];
  triggerSource: string;
  stateDir: string;
  /** Memoised reads, so two stages asking about the same item cost one call. */
  comments(number: number): Promise<Comment[]>;
  /** The comments the loop's account wrote, the only ones whose markers the loop reads. */
  loopComments(number: number): Promise<Array<LoopText<Comment>>>;
  commits(number: number): Promise<PullCommit[]>;
  issue(number: number): Promise<Issue | undefined>;
  /**
   * The account the loop writes as, read once per pass. Only text it wrote counts as the loop's:
   * a marker, signature or claim from any other account is never read.
   */
  viewerLogin(): Promise<LoopAccount>;
  /**
   * Whether someone who is not a collaborator has commented on an issue. Asked of GitHub itself also where
   * `store` leaves other accounts' comments out: a run that reads the issue on its own could still meet them.
   */
  outsiderCommented(issue: number): Promise<boolean>;
  /** The account whose issues, pull requests and comments are the only ones the loop works on; absent where it works on anyone's. */
  onlyWorkOf?: LoopAccount;
  /** Whether a runtime can start for this kind of entry. */
  readiness(runtime: RuntimeId, entry: RuntimeProbe['entry']): Promise<Outcome | undefined>;
  /** Every readiness answer this pass has had, in the order it came; no outcome means ready. */
  readinessAnswers: ReadonlyArray<RuntimeProbe & { outcome: Outcome | undefined }>;
  /** Drop what is cached about an item after the pass wrote to it. */
  forget(number: number): void;
  log(line: string): void;
}
