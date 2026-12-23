import { AsyncLocalStorage } from 'node:async_hooks';
import { causeKey } from './causes.js';
import type { ActResult, Fault, Item, StagePlan } from './types.js';

/**
 * A run that could not start only because a grant already has as many runs in flight as
 * it allows. Not a refusal of the work: it wrote no run record and spent no attempt, so
 * it starts once a run of that grant ends, in this pass or a later one. It never makes a
 * stage try a worse option; the review ladder in particular does not step down for it.
 */
export class CapacityWait extends Error {
  override readonly name = 'CapacityWait';
  constructor(readonly grants: string[], readonly reason: string) {
    super(`waiting for a free slot: ${reason.replace(/\.$/, '')}`);
  }
}

/** Thrown where a run was about to start after the loop was asked to stop. */
class StopRequested extends Error {
  override readonly name = 'StopRequested';
}

/** The subject a planned item is about: the issue or pull request number, or its ref when it names none. */
export function subjectOf(ref: string): string {
  const n = /#(\d+)/.exec(ref)?.[1];
  return n === undefined ? ref : `#${n}`;
}

export const IN_FLIGHT_REASON = 'a run for this subject is in flight';

interface Task {
  seq: number;
  plan: StagePlan;
  item: Item & { act: () => Promise<ActResult> };
  subjects: string[];
  queue: ActQueue;
  /** The grant it holds a slot of, from choosing it until a run under it completes or it moves on to another. */
  grant?: string | undefined;
  /** No run record counts that slot: the item is about to claim it, or is between two tries. */
  starting: boolean;
  /** What a model run already came to for it. Starting it over would run that model twice. */
  ran?: string;
  /** Set while it waits for one of these grants to have a free slot. */
  waitingOn?: CapacityWait;
  /** Set while it waits part way through, holding no slot: told whether to try again, once it has one. */
  resume?: ((tryAgain: boolean) => void) | undefined;
  tryAgain?: boolean;
}

const current = new AsyncLocalStorage<Task>();

/**
 * Tell the queue which grant the run in hand dispatches under, so a run waiting on that
 * grant knows when to try again. A slot it held of another grant is free from here.
 */
export function usingGrant(grantId: string): void {
  const task = current.getStore();
  if (!task) return;
  if (task.grant !== grantId) task.queue.free(task);
  task.grant = grantId;
  task.starting = true;
}

/** Tell the queue the run in hand is recorded, so the grant's own count includes it from here. */
export function claimed(): void {
  const task = current.getStore();
  if (task) task.starting = false;
}

/** Tell the queue the item in hand needs its grant no more, whatever it still has to write. */
export function freeGrant(): void {
  const task = current.getStore();
  task?.queue.free(task);
}

/**
 * How many other items of this pass are about to claim a run on the grant. A preview
 * counts them, so an item that would lose the claim waits before it writes anything,
 * such as a ticket's claim comment. The claim itself counts run records alone.
 */
export function startingOn(grantId: string): number {
  const task = current.getStore();
  return task ? task.queue.startingOn(grantId, task) : 0;
}

/**
 * Called before a run is dispatched, and again inside its claim: an item still setting up
 * when a stop arrives starts no model. The claim is one synchronous step, so no stop can
 * arrive between that second check and the run being recorded.
 */
export function beforeDispatch(): void {
  if (current.getStore()?.queue.stopped) throw new StopRequested('the loop was asked to stop');
}

/**
 * Tell the queue a model ran for the item in hand, and what came of it. The slot that run
 * had stays this item's until it frees it: its next try may be on the same grant. `counted`
 * says the run's record still counts that slot, as one with an unknown outcome does, so the
 * item must not count it a second time.
 */
export function modelRan(what: string, counted = false): void {
  const task = current.getStore();
  if (!task) return;
  task.ran = what;
  task.starting = task.grant !== undefined && !counted;
}

/**
 * Wait for the grant to have a free slot, part way through an item that cannot start over
 * because a model already ran for it. It gives back its place in the pass meanwhile.
 * Resolves to false when no run of this pass will free one, so there is nothing to wait for.
 */
export async function untilFree(grantId: string, reason: string): Promise<boolean> {
  const task = current.getStore();
  return task ? task.queue.pause(task, new CapacityWait([grantId], reason)) : false;
}

const holdsOneOf = (task: Task, wait: CapacityWait): boolean => task.grant !== undefined && wait.grants.includes(task.grant);
const share = (a: Task, b: Task): boolean => a.subjects.some((s) => b.subjects.includes(s));

const notStarted = (task: Task): ActResult => ({
  produced: false,
  summary: task.ran ? `nothing more was started, because the loop was asked to stop; ${task.ran}` : 'not started: the loop was asked to stop',
});

/**
 * The pass's act phase: runs planned items as slots allow.
 *
 * Planned items take free slots in plan order, up to `limit` at once. An item whose grant
 * is at capacity gives its slot back and waits. It starts again when an item of this pass
 * is done with that grant, and when none holds it any more it waits for the next pass
 * instead. A subject is taken from the moment its item is added until its run ends
 * or is finally turned away, so no subject has two runs at once. A stop request starts
 * nothing more: what is running finishes, and what had not started says so.
 *
 * Results land on the items. The pass records them, in plan order, after `drain`.
 * docs/adr/20261221-runs-dispatch-concurrently.md
 */
export class ActQueue {
  private seq = 0;
  private queued: Task[] = [];
  private parked: Task[] = [];
  private readonly running = new Set<Task>();
  private waiters: Array<() => void> = [];

  constructor(
    private readonly limit: number,
    private readonly signal?: AbortSignal,
    /** The subjects an item is about; a pull request that works a ticket is about both. */
    private readonly subjects: (ref: string) => string[] = (ref) => [subjectOf(ref)],
    /** Called as each item's run ends, before anything else starts. */
    private readonly settled: (item: Item) => void = () => {},
  ) {
    signal?.addEventListener('abort', () => this.advance(), { once: true });
  }

  get stopped(): boolean {
    return this.signal?.aborted === true;
  }

  /** The subjects with an item queued, waiting or running now. */
  taken(): Set<string> {
    return new Set([...this.queued, ...this.parked, ...this.running].flatMap((t) => t.subjects));
  }

  /**
   * Turn every item of a freshly planned stage whose subject is taken into a skip, so no
   * subject has two runs. `before` is what was taken when planning began: a run that ended
   * while the stage was being planned may have changed what the stage had already read.
   */
  skipTaken(plan: StagePlan, before: ReadonlySet<string> = new Set()): void {
    const taken = new Set([...before, ...this.taken()]);
    for (const item of plan.items) {
      if (!this.subjects(item.ref).some((s) => taken.has(s))) continue;
      item.decision = { kind: 'skip', reason: IN_FLIGHT_REASON };
      delete item.act;
      // What the stage would answer an operator's label with was read before the run in flight ends.
      delete item.ask;
    }
  }

  /** Queue a stage's dispatch items, in plan order. */
  add(plan: StagePlan): void {
    for (const item of plan.items) {
      if (item.decision.kind !== 'dispatch' || !item.act) continue;
      this.queued.push({ seq: this.seq++, plan, item: item as Task['item'], subjects: this.subjects(item.ref), queue: this, starting: false });
    }
    this.advance();
  }

  /**
   * Resolves when the next stage may be planned: a slot is free and no planned run is
   * waiting for one. A run waiting on a busy grant is not waiting for a slot.
   */
  async whenPlannable(): Promise<void> {
    while (!this.stopped && (this.running.size >= this.limit || this.queued.length > 0)) await this.change();
  }

  /** Resolves when every run this queue started has ended. */
  async drain(): Promise<void> {
    while (this.running.size > 0 || this.queued.length > 0 || this.parked.length > 0) await this.change();
  }

  startingOn(grantId: string, except: Task): number {
    return [...this.running].filter((t) => t !== except && t.starting && t.grant === grantId).length;
  }

  /** The item is done with its grant: whoever waits on that grant tries again, in plan order. */
  free(task: Task): void {
    if (task.grant === undefined) return;
    const back = this.parked.filter((p) => holdsOneOf(task, p.waitingOn!));
    task.grant = undefined;
    task.starting = false;
    for (const p of back) this.requeue(p, true);
    if (back.length > 0) this.advance();
  }

  /** Hold an item where it stands until the grant it waits on may have room; see `untilFree`. */
  pause(task: Task, wait: CapacityWait): Promise<boolean> {
    return new Promise((resume) => {
      task.resume = resume;
      this.park(task, wait);
    });
  }

  private change(): Promise<void> {
    return new Promise((done) => this.waiters.push(done));
  }

  private requeue(task: Task, tryAgain: boolean): void {
    this.parked = this.parked.filter((p) => p !== task);
    task.tryAgain = tryAgain;
    this.queued = [...this.queued, task].sort((a, b) => a.seq - b.seq);
  }

  /** Bring the queue to rest after any event: settle what cannot start, start what can, wake who waits. */
  private advance(): void {
    if (this.stopped) {
      const left = [...this.queued, ...this.parked];
      this.queued = [];
      this.parked = [];
      for (const task of left) {
        // One paused part way through has work to wind up, and starts nothing more.
        if (task.resume) this.enter(task, false);
        else this.finish(task, notStarted(task));
      }
    }
    while (this.running.size < this.limit) {
      const next = this.queued.findIndex((t) => ![...this.running].some((r) => share(r, t)));
      if (next < 0) break;
      const [task] = this.queued.splice(next, 1);
      this.enter(task!, task!.tryAgain === true);
    }
    const waiters = this.waiters;
    this.waiters = [];
    for (const done of waiters) done();
  }

  /** Give an item a slot: start it, or let it go on from where it paused. */
  private enter(task: Task, tryAgain: boolean): void {
    this.running.add(task);
    const { resume } = task;
    task.resume = undefined;
    if (resume) resume(tryAgain);
    else void this.run(task);
  }

  private async run(task: Task): Promise<void> {
    let result: ActResult | CapacityWait;
    try {
      result = await current.run(task, task.item.act);
    } catch (err) {
      result = err instanceof CapacityWait ? err : err instanceof StopRequested ? notStarted(task) : threw(task, err);
    }
    if (result instanceof CapacityWait) {
      this.park(task, result);
      return;
    }
    this.running.delete(task);
    this.finish(task, result);
    this.free(task);
    this.advance();
  }

  /**
   * Give back an item's slot until a grant it waits on may have room. If it was about to
   * claim a slot, another loop took it, so nobody waiting on that grant is woken for it:
   * each would set up, and a sweep post its claim, only to find the grant taken too.
   */
  private park(task: Task, wait: CapacityWait): void {
    this.running.delete(task);
    task.grant = undefined;
    task.starting = false;
    task.waitingOn = wait;
    this.parked.push(task);
    // Only an item of this pass can be seen to finish. A grant none holds is busy elsewhere, and waits for the next pass.
    const running = [...this.running];
    for (const p of [...this.parked]) {
      if (!(p.ran !== undefined && !p.resume) && running.some((r) => holdsOneOf(r, p.waitingOn!))) continue;
      if (p.resume) {
        this.requeue(p, false);
        continue;
      }
      this.parked = this.parked.filter((q) => q !== p);
      const { grants, message } = p.waitingOn!;
      this.finish(p, {
        produced: false, waiting: true, summary: `${message}${p.ran ? `; ${p.ran}` : ''}; the next pass plans it again`,
        // Those runs have a dispatcher alive to end them, so this has a known end and is no stall.
        causes: [{ key: 'no free slot on the grant', detail: message, wait: { on: 'run', what: `a run under ${grants.join(' or ')} to end` } }],
      });
    }
    this.advance();
  }

  private finish(task: Task, result: ActResult): void {
    task.item.result = result;
    this.settled(task.item);
  }
}

function threw(task: Task, err: unknown): ActResult {
  const message = err instanceof Error ? err.message : String(err);
  const fault: Fault = {
    stage: task.plan.stage, kind: 'error', subject: task.item.ref, detail: 'acting on the item threw',
    evidence: err instanceof Error ? err.stack ?? message : message,
  };
  return {
    produced: false, summary: `error: ${message}`, blocked: `error: ${message}`, faults: [fault],
    causes: [{ key: `error: ${causeKey(message)}`, detail: `error: ${message}` }],
  };
}
