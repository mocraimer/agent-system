import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ActQueue, beforeDispatch, CapacityWait, IN_FLIGHT_REASON, modelRan, subjectOf, usingGrant } from './act-queue.js';
import type { ActResult, Item, StagePlan } from './types.js';

/*
 * The order in which a pass's runs start, wait and end
 * (docs/adr/20261221-runs-dispatch-concurrently.md), on items that are only promises.
 */

const done: ActResult = { produced: true, summary: 'done' };

/** Items that hold until the test ends them, on grants with a number of free slots. */
class Bench {
  started: string[] = [];
  private ends = new Map<string, () => void>();
  constructor(readonly slots: Record<string, number> = {}) {}
  item(ref: string, grant = 'grant_free'): Item {
    return {
      ref, decision: { kind: 'dispatch', detail: 'ready' },
      act: async () => {
        await Promise.resolve();
        usingGrant(grant);
        if (this.slots[grant] === 0) throw new CapacityWait([grant], `${grant} is busy`);
        beforeDispatch();
        if (this.slots[grant] !== undefined) this.slots[grant]--;
        this.started.push(ref);
        await new Promise<void>((end) => this.ends.set(ref, end));
        if (this.slots[grant] !== undefined) this.slots[grant]++;
        modelRan('the model ran');
        return done;
      },
    };
  }
  async end(ref: string): Promise<void> { this.ends.get(ref)!(); await tick(); }
}

const plan = (stage: StagePlan['stage'], ...items: Item[]): StagePlan => ({ stage, items, notes: [], faults: [] });
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 2));
const resolved = async (p: Promise<void>): Promise<boolean> => Promise.race([p.then(() => true), tick().then(() => false)]);

describe('the act queue', () => {
  it('starts items in plan order, up to the limit, and plans the next stage only when none waits for a slot', async () => {
    const bench = new Bench();
    const queue = new ActQueue(2);
    queue.add(plan('review', bench.item('PR #1'), bench.item('PR #2'), bench.item('PR #3')));
    await tick();
    assert.deepEqual(bench.started, ['PR #1', 'PR #2']);
    assert.equal(await resolved(queue.whenPlannable()), false, 'PR #3 waits for a slot');
    await bench.end('PR #2');
    assert.deepEqual(bench.started, ['PR #1', 'PR #2', 'PR #3']);
    assert.equal(await resolved(queue.whenPlannable()), false, 'both slots are taken');
    await bench.end('PR #1');
    assert.equal(await resolved(queue.whenPlannable()), true);
    await bench.end('PR #3');
    await queue.drain();
  });

  it('gives back the slot of an item whose grant is busy, and starts it when a run of that grant ends', async () => {
    const bench = new Bench({ grant_review: 1 });
    const queue = new ActQueue(2);
    const waits = bench.item('PR #2', 'grant_review');
    queue.add(plan('review', bench.item('PR #1', 'grant_review'), waits));
    await tick();
    assert.equal(await resolved(queue.whenPlannable()), true, 'a run waiting on a grant does not hold the next stage back');
    queue.add(plan('fix', bench.item('PR #3')));
    await tick();
    assert.deepEqual(bench.started, ['PR #1', 'PR #3']);
    await bench.end('PR #1');
    assert.deepEqual(bench.started, ['PR #1', 'PR #3', 'PR #2']);
    await bench.end('PR #2');
    await bench.end('PR #3');
    await queue.drain();
    assert.deepEqual(waits.result, done);
  });

  it('leaves an item for the next pass when no run of this pass holds the grant it waits on', async () => {
    const bench = new Bench({ grant_review: 0 });
    const queue = new ActQueue(3);
    const items = [bench.item('PR #1', 'grant_review'), bench.item('PR #2', 'grant_review')];
    queue.add(plan('review', ...items));
    await queue.drain();
    for (const item of items) {
      const detail = 'waiting for a free slot: grant_review is busy';
      assert.deepEqual(item.result, {
        produced: false, waiting: true, summary: `${detail}; the next pass plans it again`,
        causes: [{ key: 'no free slot on the grant', detail, wait: { on: 'run', what: 'a run under grant_review to end' } }],
      });
    }
  });

  it('never runs a model twice for an item that waits after its first run', async () => {
    const queue = new ActQueue(2);
    const bench = new Bench({ grant_review: 1 });
    let runs = 0;
    const twice: Item = {
      ref: '#9', decision: { kind: 'dispatch', detail: 'draft, then review' },
      act: async () => {
        await tick();
        runs++;
        modelRan('the model ran');
        throw new CapacityWait(['grant_review'], 'grant_review is busy');
      },
    };
    queue.add(plan('shape', bench.item('#8', 'grant_review'), twice));
    await tick(); await tick();
    await bench.end('#8');
    await queue.drain();
    assert.equal(runs, 1);
    assert.equal(twice.result?.waiting, true);
  });

  it('skips a planned item whose subject has a run in flight, waiting or queued, and takes its label answer off', async () => {
    const bench = new Bench({ grant_busy: 1 });
    // PR #5 works ticket #50: either name takes both.
    const queue = new ActQueue(2, undefined, (ref) => (ref === 'PR #5' ? ['#5', '#50'] : [subjectOf(ref)]));
    queue.add(plan('review', bench.item('PR #5', 'grant_busy'), bench.item('PR #6', 'grant_busy')));
    await tick();
    const next = plan('fix', { ...bench.item('PR #5'), ask: { label: 'apply-comment' } }, bench.item('#50'), bench.item('PR #6'), bench.item('PR #7'));
    queue.skipTaken(next);
    assert.deepEqual(next.items.map((i) => (i.decision.kind === 'skip' ? i.decision.reason : i.decision.kind)),
      [IN_FLIGHT_REASON, IN_FLIGHT_REASON, IN_FLIGHT_REASON, 'dispatch']);
    assert.equal(next.items[0]!.ask, undefined);
    assert.equal(IN_FLIGHT_REASON, 'a run for this subject is in flight');
    await bench.end('PR #5');
    await bench.end('PR #6');
    const later = plan('merge', bench.item('PR #5'));
    queue.skipTaken(later);
    assert.equal(later.items[0]!.decision.kind, 'dispatch', 'an ended run frees its subject');
    await queue.drain();
  });

  it('never runs two items of one stage for the same subject at once', async () => {
    const bench = new Bench();
    const queue = new ActQueue(3);
    queue.add(plan('close', bench.item('#1'), bench.item('#1 again'), bench.item('#2')));
    await tick();
    assert.deepEqual(bench.started, ['#1', '#2']);
    await bench.end('#1');
    assert.deepEqual(bench.started, ['#1', '#2', '#1 again']);
    await bench.end('#1 again');
    await bench.end('#2');
    await queue.drain();
  });

  it('starts nothing after a stop: running items finish, queued, waiting and still-preparing ones say so', async () => {
    const stopping = new AbortController();
    const bench = new Bench({ grant_review: 1 });
    const queue = new ActQueue(3, stopping.signal);
    const [running, waiting] = [bench.item('PR #1', 'grant_review'), bench.item('PR #2', 'grant_review')];
    // What an item does before its run, such as a sweep's claim comment, must not happen either.
    let began = false;
    const queued: Item = { ref: 'PR #5', decision: { kind: 'dispatch', detail: 'ready' }, act: () => { began = true; beforeDispatch(); return Promise.resolve(done); } };
    let prepared!: () => void;
    const preparing: Item = {
      ref: 'PR #3', decision: { kind: 'dispatch', detail: 'ready' },
      act: async () => { await new Promise<void>((r) => { prepared = r; }); beforeDispatch(); return done; },
    };
    queue.add(plan('review', running, waiting, preparing, bench.item('PR #4'), queued));
    await tick();
    assert.deepEqual(bench.started, ['PR #1', 'PR #4']);
    stopping.abort();
    prepared();
    assert.equal(await resolved(queue.whenPlannable()), true);
    await bench.end('PR #1');
    await bench.end('PR #4');
    await queue.drain();
    assert.deepEqual(bench.started, ['PR #1', 'PR #4']);
    assert.deepEqual(running.result, done);
    assert.equal(began, false);
    for (const item of [waiting, preparing, queued]) assert.equal(item.result?.summary, 'not started: the loop was asked to stop');
  });

  it('turns a throwing item into an error result and goes on', async () => {
    const queue = new ActQueue(1);
    const bad: Item = { ref: 'PR #1', decision: { kind: 'dispatch', detail: 'ready' }, act: () => Promise.reject(new Error('boom')) };
    const good: Item = { ref: 'PR #2', decision: { kind: 'dispatch', detail: 'ready' }, act: () => Promise.resolve(done) };
    queue.add(plan('review', bad, good));
    await queue.drain();
    assert.equal(bad.result?.blocked, 'error: boom');
    assert.deepEqual(bad.result?.faults?.map((f) => [f.stage, f.kind, f.subject]), [['review', 'error', 'PR #1']]);
    assert.deepEqual(good.result, done);
  });
});
