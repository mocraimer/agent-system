import type { Classification } from '../loop/supervisor.js';
import type { StageName } from '../loop/types.js';

/**
 * What the console's page draws, as the server hands it out. The server decides
 * what everything means; the page only draws it. An absent optional field means
 * "not known", and the page says so instead of drawing a zero.
 *
 * Times are ISO strings. A project is named by the id the server gave it at
 * startup; the page never sends a repository or a path.
 */

/** `GET /api/live?since=<revision>`: the whole home, or only that nothing moved. */
export type LiveAnswer = { revision: string; at: string; unchanged: true } | LivePicture;

export interface LivePicture {
  revision: string;
  /** The server's clock when it answered; ages are counted from here. */
  at: string;
  unchanged?: false;
  projects: ProjectPicture[];
  windows: WindowPicture[];
  /** The usage windows have not been read yet: `windows` being empty says nothing. */
  windowsReading?: true;
  /** The usage windows, or some of them, could not be read; `windows` holds what could be, the last good read included. */
  windowsError?: string;
}

export interface ProjectPicture {
  id: string;
  /** The repository's name without its owner. */
  name: string;
  repo: string;
  store: StoreFreshness;
  /** The coordinator's own records: still being read after a start, read, or their last read failed. */
  records: 'reading' | 'ready' | 'failed';
  /** With `failed`: why. The runs shown are then the last good read, or none. */
  recordsError?: string;
  /** Record files that could not be read and are left out, at most 5; one whose owner cannot be told is on every project. */
  damaged?: string[];
  loop: LoopPicture;
  /** The furthest stage the store configuration's default lets the loop do by itself. */
  stopAfter?: StageName;
  /** All nine stages, in the order a pass runs them. */
  stations: StationPicture[];
  /** Runs no stage claims, such as an approved task or a CI repair. */
  otherRuns: RunPicture[];
  /** Fault notices the loop opened, waiting for a person to read them. */
  faults?: Pile;
  /** The last passes, oldest first, at most 40. */
  passes: PassMark[];
  /** Every item that waits for a person, piles and faults together. Absent when there is no board. */
  waiting?: { count: number; oldestAt?: string; oldestRef?: string };
  /** Open items the loop leaves alone or has queued nowhere. Absent when there is no board. */
  offTheLine?: number;
}

export interface StoreFreshness {
  /** `none`: never read. `saved`: from the last snapshot, not read since this start. `fresh`: read since. `failed`: the latest read failed, what is shown is older. */
  state: 'none' | 'saved' | 'fresh' | 'failed';
  readAt?: string;
  refreshing: boolean;
  error?: string;
}

export interface LoopPicture {
  /**
   * `in-pass` only when the loop's own record or a run in flight shows it;
   * `between` when the process is up and nothing shows a pass; `off` when no loop
   * process holds this repository; `not-armed` when none is armed here; `unknown` when a file
   * the loop's state is told from cannot be read, or the armed loops have not been read yet.
   */
  state: 'in-pass' | 'between' | 'off' | 'not-armed' | 'unknown';
  /** With `unknown`: the file that cannot be read. No stage is then shown as paused or not paused. */
  error?: string;
  passStartedAt?: string;
  /** Stages with a run in flight, several at once being normal; with none in flight, the one the loop's record names. */
  stagesNow: StageName[];
  nextPassAt?: string;
  lastPass?: { endedAt: string; result: Classification; because: string };
  /** Passes in a row that had work and produced nothing. */
  stall?: { passes: number; stages: StageName[]; because: string };
}

export interface StationPicture {
  stage: StageName;
  /** What this stage does, in a few words. */
  does: string;
  /** Past the stop-line: the loop does not do it by itself. */
  beyondStop: boolean;
  paused?: { by: string; at: string };
  /** What waits for a person here; at most one pile, whatever the asks. */
  pile?: Pile;
  /** Items the operator put a hold on, apart from what waits for a decision. */
  held?: Pile;
  runs: RunPicture[];
  /** Items the loop will take here by itself, oldest first. */
  queued: string[];
  blocked: Array<{ ref: string; title: string; reason: string; since?: string }>;
}

/**
 * What is known about a board item's pull request beside its placement. The review's three
 * fields are given only while the newest review covers the current head and description.
 */
export interface ItemMarks {
  findings?: number;
  independent?: boolean;
  reviewer?: string;
  rounds?: { used: number; allowed: number };
  checks?: 'passing' | 'failing' | 'running' | 'none';
  /** Names of the failing checks; the store read keeps only their combined state, so absent for now. */
  failing?: string[];
  /** Absent for now: the store read does not take the diff's size. */
  lines?: { added: number; removed: number };
}

export type Ask =
  | 'approve' // apply `shaped` to a proposal
  | 'let-build' // apply `auto`
  | 'answer' // an escalation or a shape review's questions
  | 'merge'
  | 'close'
  | 'release-claim'
  | 'read-fault'
  | 'settle-run' // a run whose dispatcher is gone
  | 'look'; // anything the console has no action for

export interface Pile {
  count: number;
  /** The one ask they share; absent when they differ. */
  ask?: Ask;
  oldestAt?: string;
  /** Oldest first. */
  refs: string[];
  /** Set when the pile is one item. */
  title?: string;
}

export interface RunPicture {
  id: string;
  ref?: string;
  title?: string;
  stage?: StageName;
  provider: 'claude' | 'openai' | 'other';
  model: string;
  effort?: string;
  startedAt: string;
  /** Median of past runs of the same stage and model, and how many that was. */
  usual?: { ms: number; runs: number };
  /**
   * `working`; `quiet` when nothing was heard for ten minutes; `no-steps` when its
   * runtime reports nothing until it ends; `lost` when its dispatcher is gone;
   * `uncertain` when it ended remotely and nobody knows how.
   */
  state: 'working' | 'quiet' | 'no-steps' | 'lost' | 'uncertain';
  lastHeardAt?: string;
  /** A few words on the current step, never its full arguments. */
  doing?: string;
  canStop: boolean;
}

export interface PassMark {
  id: string;
  startedAt: string;
  result: Classification;
  /** How many runs it started. */
  started: number;
  /** One line, shown on hover. */
  because?: string;
}

export interface WindowPicture {
  provider: 'claude' | 'openai' | 'other';
  subscription: string;
  kind: 'five-hour' | 'weekly';
  usedPercent: number;
  /** What admission would let used + reserved + margin reach now, ramp included. */
  limitPercent: number;
  reservedPercent: number;
  roomPercent: number;
  resetsAt?: string;
  readAt: string;
  /** Too old for admission to rely on; drawn hatched with its age. */
  stale: boolean;
  /** A newer reading could not be read, so this is an older one. */
  error?: string;
}

/* ------------------------------------------------------------- deeper views */

/** `GET /api/history?hours=<n>`: everything on one time axis. */
export interface HistoryPicture {
  from: string;
  to: string;
  projects: Array<{ id: string; runs: PastRun[]; passes: PassMark[] }>;
  windows: Array<Pick<WindowPicture, 'provider' | 'subscription' | 'kind' | 'limitPercent' | 'resetsAt'> & { points: Array<[at: string, usedPercent: number]> }>;
}

export interface PastRun {
  id: string;
  ref?: string;
  stage?: StageName;
  provider: RunPicture['provider'];
  model: string;
  effort?: string;
  startedAt: string;
  /** Absent while running, or when the record cannot say when it ended. */
  endedAt?: string;
  /** `unconfirmed`: it ended and nothing confirmed that it worked. It is not the same as failed. */
  end: 'running' | 'confirmed' | 'unconfirmed' | 'stopped' | 'lost' | 'uncertain';
}

/** `GET /api/projects/<id>/runs/<run id>`: one run, live or ended. */
export interface RunDetail extends RunPicture {
  endedAt?: string;
  end: PastRun['end'];
  summary?: string;
  /** Durations of past runs of the same stage and model, newest last, at most 30. */
  past: Array<{ id: string; ms: number; end: PastRun['end'] }>;
  /** Events heard per slice of its life, oldest first; absent when its runtime reports no steps. */
  pulse?: { sliceMs: number; counts: number[] };
  /** The last steps, newest first, at most 12, a few words each. */
  steps: Array<{ at: string; what: string }>;
  settings: { requested?: string; ran?: string };
  files: string[];
  canRedispatch: boolean;
}

/** `GET /api/improve`: what ran each stage and how it went, one mark per run. */
export interface ImprovePicture {
  projects: Array<{
    id: string;
    stages: Array<{ stage: StageName; variants: VariantPicture[] }>;
    /** Open pull requests the improve stage proposed. */
    proposals: Array<{ ref: string; title: string; url: string; stage?: StageName; openedAt?: string }>;
    paused?: { by: string; at: string };
    lastAt?: string;
    /** A file of this project's cannot be read: whether the stage is paused, and when it last ran, are not known. */
    error?: string;
    trust: Array<{ workType: string; stopAfter: StageName; stages: Array<{ stage: StageName; runs: number; reviews: number; findings: number; escalations: number }> }>;
  }>;
}

export interface VariantPicture {
  provider: RunPicture['provider'];
  model: string;
  effort?: string;
  /** First characters of the prompt's digest; absent on records from before it was kept. */
  prompt?: string;
  /** The store configuration names it for this stage now. */
  inUse: boolean;
  medianMs?: number;
  /** How many runs there are, when that is more than the marks shown. */
  total?: number;
  /** Oldest first, at most 60. `derived` and `explicit` verdicts are never added together. */
  marks: Array<{ run: string; at: string; ref?: string; verdict?: 'accepted' | 'rework-needed' | 'rejected'; source?: 'derived' | 'explicit'; end: PastRun['end']; ms?: number }>;
}
