import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { createGrant } from '../core/authority.js';
import type { DispatchRequest, GrantInput } from '../core/authority.js';
import { writeFloor } from '../core/floor.js';
import { listRuns, saveRun } from '../core/run.js';
import { OPERATOR, sandbox } from '../core/testkit.js';
import type { Sandbox } from '../core/testkit.js';
import type { DispatchTaskInput } from '../commands.js';
import { coordinatorCommands, runPass } from './pass.js';
import { FakeRepo, FakeRuntime, FakeStore, FIXTURE_FLOOR, fixtureRules, fixtureStoreConfig, SHA } from './testkit.js';

/*
 * A pass reads the run history once for planning (docs/adr/20261221-runs-dispatch-concurrently.md).
 * These tests hold the two halves of that: what a pass plans from is one copy that
 * still sees the runs the pass itself records, and a claim never plans from it.
 */

const SLUG = 'example-org/larkspur';
const TRIGGER = `agentsys-loop:${SLUG}`;

let box: Sandbox;
beforeEach(() => { box = sandbox(); writeFloor(FIXTURE_FLOOR); });
afterEach(() => box.cleanup());

function reviewGrant(aggregate: GrantInput['aggregate'] = { maxDispatchesPerWindow: 100, windowHours: 24, maxConcurrentRuns: 10 }): string {
  return createGrant(OPERATOR, {
    repos: [SLUG], workClasses: ['loop-review'], triggerSources: [TRIGGER], actions: ['review'], runtimes: ['pi-local', 'claude-local'],
    profiles: ['default'], perTask: { maxAttempts: 2, maxConcurrentRuns: 1, maxPaidCallUsd: 0 }, aggregate, reason: 'fixture reviews',
  }).id;
}

const request = (taskId: string): DispatchRequest => ({
  repo: SLUG, workClass: 'loop-review', runtime: 'pi-local', profile: 'default', actions: ['review'], triggerSource: TRIGGER, taskId, settings: {},
});

const reviewDispatch = (taskId: string, pr: number, head: string): DispatchTaskInput => ({
  taskId, repo: SLUG, workClass: 'loop-review', runtime: 'pi-local', profile: 'default', actions: ['review'], triggerSource: TRIGGER,
  prompt: 'review it', settings: {}, loop: { stage: 'review', item: `PR #${pr}`, workType: 'bug', head },
  estimate: { fiveHourPercent: 1, weeklyPercent: 1, basis: 'operator-bound', uncertaintyPercent: 1, detail: 'fixture bound' },
});

describe('the pass\'s copy of the run history', () => {
  it('shows a later stage the run an earlier stage recorded in the same pass', async () => {
    reviewGrant({ maxDispatchesPerWindow: 1, windowHours: 24, maxConcurrentRuns: 10 });
    const commands = coordinatorCommands(() => new FakeRuntime('pi-local'));
    const head = SHA('head-5');
    assert.equal(commands.authorize(request('loop-review-pr6-t1')).allowed, true, 'the grant has its one dispatch left');
    assert.deepEqual(commands.reviewsRun(SLUG, 5), []);

    const result = await commands.dispatch(reviewDispatch('loop-review-pr5-t1', 5, head));
    assert.equal(result.outcome.kind, 'completed');

    assert.deepEqual(commands.reviewsRun(SLUG, 5), [{ head }], 'the review just recorded counts toward the pull request');
    const after = commands.authorize(request('loop-review-pr6-t1'));
    assert.equal(after.allowed, false, 'the dispatch this pass made spent the grant');
    if (!after.allowed) assert.match(after.outcome.summary, /used 1 of 1 dispatches/);
  });

  it('never refuses for what a run in it has since come to, whatever budget the run counted against', () => {
    const base = {
      attempt: 1, limits: { maxAttempts: 2, maxConcurrentRuns: 1, maxPaidCallUsd: 0 }, runtime: 'pi-local' as const, profile: 'default', actions: ['review' as const],
      settings: { requested: { model: 'm', effort: 'e' }, resolved: { model: 'm', effort: 'e' }, observed: { model: 'unknown', effort: 'unknown' } },
      startedAt: new Date().toISOString(), runtimeDispatched: true, repo: SLUG, workClass: 'loop-review',
    };
    // What each run was when the copy was taken, what it became, and the check that counted it.
    const cases = [
      { name: 'its task\'s runs in flight', taskId: 'same-task', was: { status: 'running' as const }, is: { status: 'checks-failed' as const }, refusal: /Task already has 1 run/, window: 100, slots: 10 },
      { name: 'the grant\'s slots, by an outcome that was unknown', taskId: 'other', was: { status: 'remote-uncertain' as const }, is: { status: 'checks-failed' as const }, refusal: /never settled/, window: 100, slots: 1 },
      { name: 'the grant\'s window', taskId: 'other', was: { status: 'running' as const, runtimeDispatched: false }, is: { status: 'quota-waiting' as const, runtimeDispatched: false, promptNotSent: true as const }, refusal: /used 1 of 1 dispatches/, window: 1, slots: 10 },
    ];
    for (const { name, taskId, was, is, refusal, window, slots } of cases) {
      const fresh = sandbox();
      writeFloor(FIXTURE_FLOOR);
      const grant = reviewGrant({ maxDispatchesPerWindow: window, windowHours: 24, maxConcurrentRuns: slots });
      const run = { ...base, id: 'run_elsewhere', taskId, authority: { type: 'grant' as const, id: grant, version: 1 } };
      saveRun({ ...run, ...was });
      const commands = coordinatorCommands(() => new FakeRuntime('pi-local'));
      const before = commands.authorize(request('same-task'));
      assert.ok(!before.allowed && refusal.test(before.outcome.summary), name);
      saveRun({ ...run, ...is });
      assert.equal(commands.authorize(request('same-task')).allowed, true, name);
      fresh.cleanup();
    }
    process.env['AGENTSYS_STATE'] = box.root;
  });

  it('never stands in for the history a claim reads', async () => {
    const grant = reviewGrant({ maxDispatchesPerWindow: 100, windowHours: 24, maxConcurrentRuns: 1 });
    const commands = coordinatorCommands(() => new FakeRuntime('pi-local'));
    assert.equal(commands.authorize(request('loop-review-pr7-t1')).allowed, true, 'the copy is taken with the grant idle');

    // Another loop sharing the grant starts a run after the copy was taken.
    const [template] = [{
      id: 'run_elsewhere', taskId: 'loop-review-pr99-t1', attempt: 1, authority: { type: 'grant' as const, id: grant, version: 1 },
      limits: { maxAttempts: 2, maxConcurrentRuns: 1, maxPaidCallUsd: 0 }, runtime: 'pi-local' as const, profile: 'default', actions: ['review' as const],
      settings: { requested: { model: 'm', effort: 'e' }, resolved: { model: 'm', effort: 'e' }, observed: { model: 'unknown', effort: 'unknown' } },
      startedAt: new Date().toISOString(), status: 'running' as const, runtimeDispatched: true, repo: SLUG, workClass: 'loop-review',
    }];
    saveRun(template);

    assert.equal(commands.authorize(request('loop-review-pr7-t1')).allowed, true, 'the preview still plans from its copy');
    const result = await commands.dispatch(reviewDispatch('loop-review-pr7-t1', 7, SHA('head-7')));
    assert.equal(result.runtimeDispatched, false, 'the claim read the run recorded since');
    assert.match(result.outcome.summary, /already has 1 concurrent run/);
    assert.equal(listRuns().filter((r) => r.taskId === 'loop-review-pr7-t1').length, 0, 'a refused claim writes no run record');
  });
});

describe('how often a pass reads the run history', () => {
  /** Listing the run records' directory is what reading the whole history starts with; those a claim does under the dispatch lock count apart. */
  async function countingReads(run: () => Promise<unknown>): Promise<{ outside: number; claims: number }> {
    const counted = { outside: 0, claims: 0 };
    const list = fs.readdirSync;
    const depth = Error.stackTraceLimit;
    Error.stackTraceLimit = 40;
    mock.method(fs, 'readdirSync', ((...args: Parameters<typeof fs.readdirSync>) => {
      if (args[0] === join(box.root, 'runs')) counted[/\bclaimDispatch\b/.test(new Error().stack ?? '') ? 'claims' : 'outside']++;
      return list(...args);
    }) as typeof fs.readdirSync);
    syncBuiltinESMExports();
    try {
      await run();
    } finally {
      mock.restoreAll();
      syncBuiltinESMExports();
      Error.stackTraceLimit = depth;
    }
    return counted;
  }

  /** Run one real pass over `count` pull requests that each need a review. */
  async function readsFor(count: number): Promise<{ outside: number; claims: number; dispatches: number }> {
    reviewGrant();
    const store = new FakeStore();
    const heads = new Map<string, string>();
    for (let n = 1; n <= count; n++) {
      const head = SHA(`pr-${n}`);
      store.addPull({ number: n, headRefOid: head });
      heads.set(`loop-review-pr${n}-${head.slice(0, 8)}-t1`, head);
    }
    const runtime = new FakeRuntime('pi-local', (input) => `REVIEW_RESULT head=${heads.get(input.taskId)} findings=0`);
    const commands = coordinatorCommands(() => runtime);
    const reads = await countingReads(() => runPass({ repo: new FakeRepo(fixtureStoreConfig({ defaultRung: 4 })), store, commands, rules: fixtureRules() }, { dryRun: false }));
    return { ...reads, dispatches: runtime.started.length };
  }

  it('does not grow with the number of items in the pass, claims under the dispatch lock aside', async () => {
    const small = await readsFor(2);
    box.cleanup(); box = sandbox(); writeFloor(FIXTURE_FLOOR);
    const large = await readsFor(20);
    assert.deepEqual([small.dispatches, large.dispatches], [2, 20]);
    assert.ok(small.claims >= 2 && large.claims === 10 * small.claims, 'every claim reads the history itself');
    assert.equal(large.outside, small.outside);
    assert.ok(small.outside <= 3, `a pass reads the history ${small.outside} times outside its claims`);
  });
});
