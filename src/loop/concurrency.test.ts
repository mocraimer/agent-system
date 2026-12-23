import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { listReservations } from '../core/admission.js';
import { createGrant } from '../core/authority.js';
import type { ActionId, GrantInput } from '../core/authority.js';
import { authorizeDispatch } from '../core/authorize.js';
import { writeFloor } from '../core/floor.js';
import { getRun, listRuns, saveRun } from '../core/run.js';
import { OPERATOR, sandbox } from '../core/testkit.js';
import type { Sandbox } from '../core/testkit.js';
import type { DispatchInput, DispatchResult } from '../adapters/types.js';
import { ActQueue, modelRan } from './act-queue.js';
import { dispatchWaiting } from './context.js';
import { actOnStageItem, coordinatorCommands, readState, runPass, StageRefusal } from './pass.js';
import type { PassDeps } from './pass.js';
import { concurrentRuns, parseStoreConfig, PolicyError, sweepRunsPerPass } from './policy.js';
import type { PassReport } from './supervisor.js';
import { FakeCommands, FakeRepo, FakeRuntime, FakeStore, FIXTURE_FLOOR, fixtureRules, fixtureStoreConfig, Gate, runToken, SHA, signedReviewMarker, writing } from './testkit.js';
import type { WriteOptions } from './github.js';
import type { LabelSubject } from './labels.js';
import type { LoopComment } from './markers.js';
import type { ActResult, Item, PassContext, StageName } from './types.js';

/*
 * Several model runs at once in one pass, under the operator's limits
 * (docs/adr/20261221-runs-dispatch-concurrently.md).
 *
 * Most tests drive a whole pass through the real coordinator — authority, admission,
 * run records — onto fake runtimes whose runs stay in flight until the test ends them.
 */

const SLUG = 'example-org/larkspur';
const EMPTY_BODY = createHash('sha256').update('').digest('hex');

let box: Sandbox;
beforeEach(() => { box = sandbox(); writeFloor(FIXTURE_FLOOR); });
afterEach(() => box.cleanup());

const ACTIONS: Record<string, ActionId[]> = {
  shape: ['author-changes'], assess: ['review'], sweep: ['author-changes', 'push-branch', 'open-pr'], review: ['review'],
  fix: ['author-changes', 'push-branch'], merge: ['review', 'merge-dev'],
};

/** Grant one stage's runs, on every local runtime unless told otherwise. */
function grant(stage: string, atOnce: number, opts: { budget?: number; runtimes?: GrantInput['runtimes'] } = {}): string {
  return createGrant(OPERATOR, {
    repos: [SLUG], workClasses: [`loop-${stage}`], triggerSources: [`agentsys-loop:${SLUG}`], actions: ACTIONS[stage]!,
    runtimes: opts.runtimes ?? ['pi-local', 'claude-local'], profiles: ['default'],
    perTask: { maxAttempts: 2, maxConcurrentRuns: 1, maxPaidCallUsd: 0 },
    aggregate: { maxDispatchesPerWindow: opts.budget ?? 100, windowHours: 24, maxConcurrentRuns: atOnce }, reason: `fixture ${stage}`,
  }).id;
}

/** What a run answers: a clean review at the pull request's head, or plain text. */
const answer = (input: DispatchInput): string => {
  const pr = /^loop-review-pr(\d+)-/.exec(input.taskId)?.[1];
  return pr ? `REVIEW_RESULT head=${SHA(`head-${pr}`)} findings=0 run=${runToken(input.task)}` : `text for ${input.taskId}`;
};

interface Rig { gate: Gate; pi: FakeRuntime; claude: FakeRuntime; store: FakeStore; deps: PassDeps }

function rig(limitRows: string[], store = new FakeStore(), gate = new Gate()): Rig {
  const pi = new FakeRuntime('pi-local', answer, gate);
  const claude = new FakeRuntime('claude-local', answer, gate);
  const commands = coordinatorCommands((runtime) => (runtime === 'pi-local' ? pi : claude));
  const repo = new FakeRepo(fixtureStoreConfig({ typeRows: ['| `type:chore` | 5 |'], limitRows }));
  return { gate, pi, claude, store, deps: { repo, store, commands, rules: fixtureRules() } };
}

/** Pull requests that each need a first review. */
function reviewable(store: FakeStore, ...numbers: number[]): void {
  for (const n of numbers) {
    store.addIssue({ number: n, labels: ['type:chore', 'auto', 'shaped', 'effort:home'] });
    store.addPull({ number: n, headRefOid: SHA(`head-${n}`) });
  }
}

const result = (report: PassReport, stage: string, ref: string) => report.stages.find((s) => s.stage === stage)!.items.find((i) => i.ref === ref)!;
const task = (n: number, tier = 1): string => `loop-review-pr${n}-${SHA(`head-${n}`).slice(0, 8)}-t${tier}`;
const only = (...stages: StageName[]) => ({ dryRun: false, stages });

/** Make one of a runtime's runs end before it did any work, which sends a review to its next reviewer. */
function endsEarly(runtime: FakeRuntime, ...taskIds: string[]): void {
  const dispatch = runtime.dispatch.bind(runtime);
  runtime.dispatch = async (input) => {
    const { taskId } = input;
    if (!taskIds.includes(taskId)) return dispatch(input);
    runtime.started.push(taskId);
    const settings = { model: 'x', effort: 'x' };
    return {
      outcome: { kind: 'checks-failed', taskId, runId: input.runId, promptNotSent: true, summary: 'the runtime is not signed in', nextAction: 'sign in' },
      settings: { requested: settings, resolved: settings, observed: { model: 'unknown', effort: 'unknown' } },
    };
  };
}

/** A pi-local run dispatched by another process, in flight until that process is killed or told to let it finish. */
async function dispatchElsewhere(taskId: string): Promise<{ kill: () => Promise<void>; finish: () => Promise<void> }> {
  const url = (path: string): string => JSON.stringify(new URL(path, import.meta.url).href);
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { dispatchTask } from ${url('../commands.js')};
    import { FakeRuntime, Gate } from ${url('./testkit.js')};
    const gate = new Gate();
    const runtime = new FakeRuntime('pi-local', () => undefined, gate);
    void dispatchTask({ taskId: ${JSON.stringify(taskId)}, repo: '${SLUG}', workClass: 'loop-review', runtime: 'pi-local', profile: 'default', actions: ['review'],
      triggerSource: 'agentsys-loop:${SLUG}', prompt: 'review it', settings: {},
      estimate: { fiveHourPercent: 1, weeklyPercent: 1, basis: 'operator-bound', uncertaintyPercent: 1, detail: 'fixture' } }, () => runtime);
    const told = setInterval(() => { if (gate.active.length > 0) console.log('in flight'); }, 5);
    process.stdin.once('data', () => { clearInterval(told); gate.open(); process.stdin.destroy(); });
  `], { stdio: ['pipe', 'pipe', 'inherit'] });
  await once(child.stdout, 'data');
  child.stdout.resume();
  const gone = once(child, 'exit');
  return {
    kill: async () => { child.kill('SIGKILL'); await gone; },
    finish: async () => { child.stdin.write('finish\n'); await gone; },
  };
}

/** A pi-local run whose dispatching process is killed while the run is in flight. Returns the run's id. */
async function killedDispatch(taskId: string): Promise<string> {
  await (await dispatchElsewhere(taskId)).kill();
  return listRuns().find((run) => run.taskId === taskId)!.id;
}

describe('the rows that bound concurrency', () => {
  const policy = (...limitRows: string[]) => parseStoreConfig(fixtureStoreConfig({ limitRows }));

  it('default to one run at a time and three sweeps a pass, and take the row\'s value', () => {
    assert.equal(concurrentRuns(policy()), 1);
    assert.equal(sweepRunsPerPass(policy()), 3);
    assert.equal(concurrentRuns(policy('| concurrent runs | 10 |')), 10);
    assert.equal(sweepRunsPerPass(policy('| sweep runs per pass | 5 |')), 5);
  });

  for (const row of ['concurrent runs', 'sweep runs per pass']) {
    it(`refuses a "${row}" that is not a positive whole number, naming the line`, async () => {
      for (const value of ['0', '-2', '2.5', 'many']) {
        const read = row === 'concurrent runs' ? concurrentRuns : sweepRunsPerPass;
        assert.throws(() => read(policy(`| ${row} | ${value} |`)), (e: Error) => e instanceof PolicyError && e.message.includes(`"${row}"`) && /:\d+/.test(e.message));
      }
      // A pass that cannot read its bound starts nothing and says why.
      const r = rig([`| ${row} | many |`]);
      reviewable(r.store, 1);
      r.store.addIssue({ number: 50, labels: ['type:chore', 'auto', 'shaped', 'effort:home'] });
      for (const stage of ['review', 'sweep']) grant(stage, 5);
      let recoveries = 0;
      const recover = r.deps.commands.recover.bind(r.deps.commands);
      r.deps.commands.recover = () => { recoveries++; return recover(); };
      r.gate.open();
      const report = await runPass(r.deps, only(row === 'concurrent runs' ? 'review' : 'sweep'));
      assert.equal(r.pi.started.length + r.claude.started.length, 0);
      assert.match(report.faults.map((f) => f.evidence).join(), new RegExp(`"${row}"`));
      assert.equal(recoveries, 1, 'runs a dead process left are still settled');
    });
  }
});

describe('a policy row the pass needs and cannot read', () => {
  it('starts nothing, though the row is not about concurrency, and still settles earlier runs', async () => {
    const r = rig([]);
    const policy = fixtureStoreConfig({ typeRows: ['| `type:chore` | 5 |'] }).replace('| stalled after passes | 2 |', '| stalled after passes | soon |');
    grant('review', 5);
    r.gate.open();
    reviewable(r.store, 1);
    let recoveries = 0;
    r.deps.commands.recover = () => { recoveries++; return Promise.resolve(); };
    const report = await runPass({ ...r.deps, repo: new FakeRepo(policy) }, only('review'));
    assert.deepEqual([r.pi.started.length + r.claude.started.length, recoveries, report.classification], [0, 1, 'stalled']);
    assert.match(report.faults[0]!.evidence, /"stalled after passes"/);
  });
});

describe('runs in flight at once', () => {
  it('reaches five on five grants that each have one slot, one run per stage', async () => {
    const r = rig(['| concurrent runs | 5 |', '| sweep runs per pass | 1 |']);
    for (const stage of ['shape', 'assess', 'sweep', 'review', 'merge']) grant(stage, 1);
    r.store.addIssue({ number: 1, labels: ['effort', 'effort:home'] });
    r.store.addIssue({ number: 8, body: 'unshaped', labels: ['effort:home'] });
    r.store.addIssue({ number: 50, labels: ['type:chore', 'auto', 'shaped', 'effort:home'] });
    reviewable(r.store, 20, 40);
    r.store.addComment(40, signedReviewMarker({ sha: SHA('head-40'), findings: 0, independent: true, reviewer: 'x', bodyDigest: EMPTY_BODY }));
    const pass = runPass(r.deps, { dryRun: false });
    assert.deepEqual((await r.gate.settled()).map((t) => t.split('-').slice(0, 2).join('-')),
      ['loop-shape', 'loop-assess', 'loop-sweep', 'loop-review', 'loop-merge']);
    r.gate.open();
    await pass;
    assert.equal(r.gate.peak, 5);
  });

  for (const [rows, slots, peak] of [[1, 10, 1], [5, 10, 5], [10, 10, 8], [10, 3, 3]] as const) {
    it(`reaches ${peak} of 8 reviews with the row at ${rows} and the grant at ${slots}`, async () => {
      const r = rig([`| concurrent runs | ${rows} |`]);
      grant('review', slots);
      reviewable(r.store, 1, 2, 3, 4, 5, 6, 7, 8);
      const pass = runPass(r.deps, only('review'));
      for (let ended = 0; r.pi.started.length < 8 || ended === 0; ended++) {
        const active = await r.gate.settled();
        assert.equal(active.length, Math.min(peak, 8 - ended), 'every free slot is used');
        r.gate.release(active[0]);
      }
      r.gate.open();
      const report = await pass;
      assert.equal(r.gate.peak, peak);
      assert.equal(report.stages[0]!.counts.produced, 8, 'every review ran in this one pass');
      assert.deepEqual(r.pi.started, [1, 2, 3, 4, 5, 6, 7, 8].map((n) => task(n)), 'in plan order, each on the first tier');
    });
  }
});

describe('a grant at its concurrency limit', () => {
  it('makes its runs wait without a record, an attempt or a worse reviewer, while other grants\' runs start', async () => {
    const r = rig(['| concurrent runs | 3 |']);
    grant('review', 1, { runtimes: ['pi-local'] });
    // The author's own family has room: stepping down to it is exactly what a busy grant must not cause.
    grant('review', 5, { runtimes: ['claude-local'] });
    grant('merge', 1);
    reviewable(r.store, 1, 2, 3, 40);
    r.store.addComment(40, signedReviewMarker({ sha: SHA('head-40'), findings: 0, independent: true, reviewer: 'x', bodyDigest: EMPTY_BODY }));
    const pass = runPass(r.deps, only('review', 'merge'));

    const active = await r.gate.settled();
    assert.deepEqual(active, [task(1), `loop-merge-pr40-${SHA('head-40').slice(0, 8)}`], 'the merge check runs while two reviews wait');
    assert.deepEqual(listRuns().map((run) => run.taskId).sort(), [...active].sort(), 'a waiting review has no run record');

    r.gate.release(task(1));
    assert.ok((await r.gate.settled()).includes(task(2)), 'the freed slot goes to the next review in plan order');
    r.gate.release(task(2));
    assert.ok((await r.gate.settled()).includes(task(3)));
    r.gate.open();
    const report = await pass;

    assert.deepEqual(r.pi.started, [task(1), task(2), task(3)]);
    assert.deepEqual(r.claude.started.filter((t) => t.startsWith('loop-review')), [], 'no review stepped down to the author\'s family');
    assert.equal(listRuns().filter((run) => run.taskId === task(2)).length, 1);
    assert.equal(listRuns().find((run) => run.taskId === task(2))?.attempt, 1, 'waiting spent no attempt');
    assert.equal(report.stages[0]!.counts.produced, 3);
  });

  it('held by another loop leaves the work waiting for the next pass, and is no stall while that loop is there to end its run', async () => {
    grant('review', 1);
    const other = rig(['| concurrent runs | 5 |']);
    reviewable(other.store, 90);
    const elsewhere = runPass(other.deps, only('review'));
    await other.gate.settled();

    const r = rig(['| concurrent runs | 5 |']);
    r.gate.open();
    reviewable(r.store, 1, 2);
    const first = await runPass(r.deps, only('review'));
    assert.equal(first.classification, 'waiting');
    assert.deepEqual(first.stages[0]!.counts, { queue: 2, dispatched: 0, produced: 0, blocked: 0, waiting: 2 });
    assert.match(result(first, 'review', 'PR #1').result!, /^waiting for a free slot: .*already has 1 concurrent run\(s\); its limit is 1; the next pass plans it again$/);
    assert.equal(listRuns().length, 1, 'only the other loop\'s run is recorded');

    // `stalled after passes` is 2 here.
    const second = await runPass({ ...r.deps, commands: coordinatorCommands(() => r.pi) }, only('review'));
    assert.deepEqual([second.classification, second.faults], ['waiting', []]);
    assert.match(second.because, /PR #1 waiting: a run under grant_\w+ to end/);

    other.gate.open();
    await elsewhere;
    const third = await runPass({ ...r.deps, commands: coordinatorCommands(() => r.pi) }, only('review'));
    assert.equal(third.classification, 'progress');
    assert.equal(r.pi.started.length, 2);
  });

  it('taken by another loop between a run\'s preview and its claim makes that run wait too', async () => {
    grant('review', 1);
    const other = rig(['| concurrent runs | 1 |']);
    reviewable(other.store, 90);
    const r = rig(['| concurrent runs | 1 |']);
    r.gate.open();
    reviewable(r.store, 1);
    let elsewhere: Promise<PassReport> | undefined;
    const dispatch = r.deps.commands.dispatch.bind(r.deps.commands);
    r.deps.commands.dispatch = async (input) => {
      elsewhere ??= runPass(other.deps, only('review'));
      await other.gate.settled();
      return dispatch(input);
    };
    const report = await runPass(r.deps, only('review'));
    assert.deepEqual(report.stages[0]!.counts, { queue: 1, dispatched: 0, produced: 0, blocked: 0, waiting: 1 });
    assert.deepEqual([r.pi.started, r.claude.started], [[], []], 'no worse reviewer was tried');
    assert.deepEqual(listRuns().map((run) => run.taskId), [task(90)], 'and the claim left no record');
    other.gate.open();
    await elsewhere;
  });

  for (const [who, held] of [['another loop', true], ['a run of this pass', false]] as const) {
    it(`used up by ${who} makes a ticket's sweep wait before it claims the ticket`, async () => {
      grant('sweep', 1);
      const sweeps = (r: Rig, ...numbers: number[]): void => {
        for (const n of numbers) r.store.addIssue({ number: n, labels: ['type:chore', 'auto', 'shaped', 'effort:home'] });
      };
      const claims = (r: Rig): number[] => r.store.writes.filter((w) => w.kind === 'comment').map((w) => w.target);
      const other = rig([]);
      sweeps(other, 90);
      const elsewhere = held ? runPass(other.deps, only('sweep')) : undefined;
      if (held) await other.gate.settled();

      const r = rig(['| concurrent runs | 5 |']);
      sweeps(r, 50, 51, 52);
      const pass = runPass(r.deps, only('sweep'));
      if (!held) {
        assert.deepEqual(await r.gate.settled(), ['loop-sweep-50']);
        assert.deepEqual(claims(r), [50], 'the two that wait have claimed nothing');
        r.gate.open();
      }
      const report = await pass;
      assert.deepEqual(claims(r), held ? [] : [50, 51, 52], 'one claim a ticket, never posted and taken back');
      assert.equal(report.stages[0]!.counts.waiting, held ? 3 : 0);
      assert.doesNotMatch(JSON.stringify(report.stages[0]!.items.map((i) => i.blocked ?? '')), /no authority/);
      other.gate.open();
      await elsewhere;
    });
  }

  it('used up by a run of a host this one is not is refused, stalls, and keeps its slot and its record', async () => {
    const id = grant('review', 1);
    const dead = await killedDispatch('loop-review-pr90-x-t1');
    // What a renamed machine finds: its own runs, under the name it had.
    const run = getRun(dead)!;
    saveRun({ ...run, dispatchOwner: { ...run.dispatchOwner!, host: 'old-name' } });
    const held = [getRun(dead), listReservations()];

    const r = rig(['| concurrent runs | 5 |']);
    r.gate.open();
    reviewable(r.store, 1);
    const first = await runPass(r.deps, only('review'));
    const told = result(first, 'review', 'PR #1').blocked!;
    assert.match(told, new RegExp(`Grant ${id} already has 1 concurrent run\\(s\\); its limit is 1\\. .*${dead} \\(pi-local, running\\)`));
    assert.match(told, /was started on the host old-name.*`agentsys recover` there or, if this machine was renamed, here under that name/);
    const second = await runPass({ ...r.deps, commands: coordinatorCommands(() => r.pi) }, only('review'));
    assert.deepEqual([first.classification === 'stalled', second.classification], [false, 'stalled']);
    assert.match(second.faults.find((f) => f.kind === 'stalled')!.evidence, new RegExp(dead));
    assert.deepEqual([r.pi.started.length, r.claude.started.length], [0, 0]);
    assert.deepEqual([getRun(dead), listReservations()], held, 'neither freed nor settled');
  });

  it('used up by a run whose loop was killed is refused, not waited on, and the refusal names the run and how to settle it', async () => {
    const id = grant('review', 1, { runtimes: ['pi-local'] });
    grant('review', 1, { runtimes: ['claude-local'] });
    const dead = await killedDispatch('loop-review-pr90-x-t1');

    const r = rig(['| concurrent runs | 5 |']);
    r.gate.open();
    reviewable(r.store, 1);
    const report = await runPass(r.deps, only('review'));
    const left = listRuns().find((run) => run.taskId === 'loop-review-pr90-x-t1')!;
    assert.deepEqual([left.id, left.status], [dead, 'running'], 'recovery asked about the run and could not settle it');
    assert.equal(report.stages[0]!.counts.waiting, 0);
    assert.deepEqual([r.pi.started, r.claude.started.length], [[], 1], 'the review moves on to the reviewer that can run');
    const told = result(report, 'review', 'PR #1').result!;
    assert.match(told, new RegExp(`Grant ${id} already has 1 concurrent run\\(s\\); its limit is 1\\. 1 of them never settled and will not free it: ${dead} \\(pi-local, running\\)`));
    assert.match(told, /On pi-local, `agentsys recover` settles a run only if its log shows it stopped; otherwise .*`agentsys resolve-pi`/);
    assert.doesNotMatch(told, /claude-web|codex-cloud/, 'only the runtimes the runs are on');
  });

  it('has room once another process\'s run ended, though the pass read the history while it was in flight', async () => {
    grant('review', 1, { runtimes: ['pi-local'] });
    grant('review', 1, { runtimes: ['claude-local'] });
    const other = await dispatchElsewhere('loop-review-pr90-x-t1');
    const r = rig(['| concurrent runs | 5 |']);
    r.gate.open();
    reviewable(r.store, 1);
    // The run ends after the pass took its copy and before the stage asks who can review.
    const commits = r.store.pullCommits.bind(r.store);
    let ended = false;
    r.store.pullCommits = async (n) => {
      if (!ended) {
        ended = true;
        assert.equal(r.deps.commands.inFlight('loop-review-pr90-x-t1'), true, 'the copy has the run in flight');
        await other.finish();
      }
      return commits(n);
    };
    await runPass(r.deps, only('review'));
    assert.ok(ended);
    assert.deepEqual([r.pi.started, r.claude.started], [[task(1)], []], 'the review does not fall to the author\'s own family');
  });

  it('is not refused for a run that ended after the history was read, in a claim as in a preview', async () => {
    grant('review', 1, { runtimes: ['pi-local'] });
    const other = await dispatchElsewhere('loop-review-pr90-x-t1');
    const inFlight = listRuns();
    await other.finish();
    const decision = authorizeDispatch({ repo: SLUG, workClass: 'loop-review', runtime: 'pi-local', profile: 'default', actions: ['review'], triggerSource: `agentsys-loop:${SLUG}`, taskId: 'x', settings: {} }, { runs: inFlight });
    assert.equal(decision.allowed, true);
  });

  it('is counted once for a run whose outcome is unknown, while its item goes on', async () => {
    grant('review', 2);
    const r = rig([]);
    const dispatch = r.pi.dispatch.bind(r.pi);
    r.pi.dispatch = async (input) => (input.taskId === 'lost'
      ? { outcome: { kind: 'remote-uncertain', summary: 'lost contact', nextAction: 'look' }, settings: { requested: input.settings, resolved: input.settings, observed: {} } } as DispatchResult
      : dispatch(input));
    const ctx = { commands: r.deps.commands } as unknown as PassContext;
    const input = (taskId: string) => ({
      taskId, repo: SLUG, workClass: 'loop-review', runtime: 'pi-local' as const, profile: 'default', actions: ['review' as const], triggerSource: `agentsys-loop:${SLUG}`,
      prompt: `REVIEW_RESULT findings=<N> run=${'0'.repeat(16)}`, settings: {}, estimate: { fiveHourPercent: 1, weeklyPercent: 1, basis: 'operator-bound' as const, uncertaintyPercent: 1, detail: 'fixture' },
    });
    let ran!: () => void, windUp!: () => void;
    const lost = new Promise<void>((done) => { ran = done; });
    const woundUp = new Promise<void>((done) => { windUp = done; });
    const item = (ref: string, act: () => Promise<unknown>): Item => ({ ref, decision: { kind: 'dispatch', detail: 'ready' }, act: async () => { await act(); return { produced: true, summary: 'done' }; } });
    const queue = new ActQueue(2);
    queue.add({ stage: 'improve', items: [
      item('PR #1', async () => { await dispatchWaiting(ctx, input('lost')); ran(); await woundUp; }),
      item('PR #2', async () => { await lost; await dispatchWaiting(ctx, input('second')); }),
    ], notes: [], faults: [] });
    assert.deepEqual(await r.gate.settled(), ['second'], 'one of the grant\'s two slots is still free');
    windUp();
    r.gate.open();
    await queue.drain();
  });

  it('is busy again while a live run is among its holders', async () => {
    grant('review', 2, { runtimes: ['pi-local'] });
    await killedDispatch('loop-review-pr90-x-t1');
    const r = rig(['| concurrent runs | 5 |']);
    reviewable(r.store, 1, 2);
    const pass = runPass(r.deps, only('review'));
    assert.deepEqual(await r.gate.settled(), [task(1)]);
    r.gate.release(task(1));
    assert.deepEqual(await r.gate.settled(), [task(2)], 'the second waited for the live one, in the same pass');
    r.gate.open();
    assert.equal((await pass).stages[0]!.counts.produced, 2);
  });

  it('is free for the next review as soon as one moves on to another reviewer', async () => {
    grant('review', 1, { runtimes: ['pi-local'] });
    grant('review', 5, { runtimes: ['claude-local'] });
    const r = rig(['| concurrent runs | 3 |']);
    // The fixture's ladder: two reviewers on pi-local, then the author's own family on claude-local.
    endsEarly(r.pi, task(1), task(1, 2));
    reviewable(r.store, 1, 2);
    const pass = runPass(r.deps, only('review'));
    assert.deepEqual((await r.gate.settled()).sort(), [task(1, 3), task(2)], 'the second starts while the first is still with its next reviewer');
    r.gate.open();
    await pass;
  });

  it('stays with a review between two reviewers on it, however many wait', async () => {
    grant('review', 1);
    const r = rig(['| concurrent runs | 3 |']);
    endsEarly(r.pi, task(1));
    reviewable(r.store, 1, 2, 3);
    // Slow enough between its two tries that a review handed the slot would have it by then.
    const pull = r.store.pull.bind(r.store);
    r.store.pull = async (n) => { if (n === 1) await new Promise((done) => setTimeout(done, 30)); return pull(n); };
    const pass = runPass(r.deps, only('review'));
    assert.deepEqual(await r.gate.settled(), [task(1, 2)]);
    r.gate.open();
    assert.equal((await pass).stages[0]!.counts.produced, 3);
  });

  for (const count of [5, 20]) {
    it(`costs ${count} reviews that share it one worktree, one fetch and two reads of the pull request each`, async () => {
      grant('review', 1, { runtimes: ['pi-local'] });
      const r = rig(['| concurrent runs | 5 |']);
      reviewable(r.store, ...Array.from({ length: count }, (_, i) => i + 1));
      const repo = r.deps.repo as Omit<FakeRepo, 'fetch'> & PassDeps['repo'];
      let fetches = 0;
      let reads = 0;
      const fetch = repo.fetch.bind(repo);
      repo.fetch = (refs) => { if (refs.some((x) => x.includes('refs/pull/'))) fetches++; return fetch(refs); };
      const pull = r.store.pull.bind(r.store);
      r.store.pull = (n) => { reads++; return pull(n); };
      const pass = runPass(r.deps, only('review'));
      let over = false;
      void pass.then(() => { over = true; });
      while (!over) {
        if (r.gate.active.length > 0) r.gate.release(r.gate.active[0]);
        await new Promise((done) => setTimeout(done, 2));
      }
      assert.equal(r.pi.started.length, count);
      assert.deepEqual({ worktrees: repo.added.length, fetches, reads }, { worktrees: count, fetches: count, reads: 2 * count });
    });
  }

  it('turns the console\'s merge away with a reason a person can act on', async () => {
    const id = grant('merge', 1);
    const other = rig([]);
    reviewable(other.store, 90);
    other.store.addComment(90, signedReviewMarker({ sha: SHA('head-90'), findings: 0, independent: true, reviewer: 'x', bodyDigest: EMPTY_BODY }));
    const elsewhere = runPass(other.deps, only('merge'));
    await other.gate.settled();
    const r = rig([]);
    reviewable(r.store, 40);
    r.store.addComment(40, signedReviewMarker({ sha: SHA('head-40'), findings: 0, independent: true, reviewer: 'x', bodyDigest: EMPTY_BODY }));
    await assert.rejects(actOnStageItem(r.deps, 'merge', 'PR #40'),
      (e: Error) => e instanceof StageRefusal && e.message.includes(`Grant ${id} already has 1 concurrent run(s)`) && /could not start PR #40 now/.test(e.message));
    other.gate.open();
    await elsewhere;
  });

  it('holds a replay trial where it stands, without its place in the pass, until the grant is free', async () => {
    grant('review', 1);
    const r = rig([]);
    const input = (taskId: string) => ({
      taskId, repo: SLUG, workClass: 'loop-review', runtime: 'pi-local' as const, profile: 'default', actions: ['review' as const], triggerSource: `agentsys-loop:${SLUG}`,
      prompt: `REVIEW_RESULT findings=<N> run=${'0'.repeat(16)}`, settings: {}, estimate: { fiveHourPercent: 1, weeklyPercent: 1, basis: 'operator-bound' as const, uncertaintyPercent: 1, detail: 'fixture' },
    });
    const ctx = { commands: r.deps.commands } as unknown as PassContext;
    const item = (ref: string, act: () => Promise<ActResult>): Item => ({ ref, decision: { kind: 'dispatch', detail: 'ready' }, act });
    let drafts = 0;
    const holder = item('PR #1', async () => { await dispatchWaiting(ctx, input('holder')); return { produced: true, summary: 'done' }; });
    const improve = item('knob x', async () => {
      drafts++;
      modelRan('a draft');
      await new Promise((done) => setTimeout(done, 5));
      const trial = await dispatchWaiting(ctx, input('trial'));
      return { produced: trial.runtimeDispatched, summary: trial.outcome.summary };
    });
    let third = false;
    const next = item('PR #3', () => { third = true; return Promise.resolve({ produced: true, summary: 'done' }); });
    const queue = new ActQueue(2);
    queue.add({ stage: 'improve', items: [holder, improve, next], notes: [], faults: [] });
    assert.deepEqual(await r.gate.settled(), ['holder']);
    assert.equal(third, true, 'an item behind it took the place it gave back');
    r.gate.release('holder');
    assert.deepEqual(await r.gate.settled(), ['trial']);
    r.gate.open();
    await queue.drain();
    assert.deepEqual([drafts, improve.result?.produced], [1, true]);

    // With nothing in the pass to free the grant, the trial is refused as it would be anywhere else.
    const other = rig([]);
    const held = other.deps.commands.dispatch(input('elsewhere'));
    await other.gate.settled();
    const alone = new ActQueue(2);
    const refused = item('knob y', async () => ({ produced: false, summary: (await dispatchWaiting({ commands: coordinatorCommands(() => r.pi) } as unknown as PassContext, input('refused'))).outcome.summary }));
    alone.add({ stage: 'improve', items: [refused], notes: [], faults: [] });
    await alone.drain();
    assert.match(refused.result!.summary, /already has 1 concurrent run/);
    other.gate.open();
    await held;
  });

  it('is never passed by two loops that share it', async () => {
    grant('review', 3);
    const gate = new Gate();
    const loops = [rig(['| concurrent runs | 3 |'], new FakeStore(), gate), rig(['| concurrent runs | 3 |'], new FakeStore(), gate)];
    reviewable(loops[0]!.store, 1, 2, 3);
    reviewable(loops[1]!.store, 11, 12, 13);
    const passes = loops.map((l) => runPass(l.deps, only('review')));
    assert.equal((await gate.settled()).length, 3);
    gate.open();
    await Promise.all(passes);
    assert.equal(gate.peak, 3);
  });
});

describe('budgets under concurrent claims', () => {
  const estimate = (weekly: number) => ({ fiveHourPercent: weekly, weeklyPercent: weekly, basis: 'operator-bound' as const, uncertaintyPercent: 1, detail: 'fixture' });
  const claim = (r: Rig, n: number, taskId = `loop-review-pr${n}-x-t1`, weekly = 1) => r.deps.commands.dispatch({
    taskId, repo: SLUG, workClass: 'loop-review', runtime: 'pi-local', profile: 'default', actions: ['review'],
    triggerSource: `agentsys-loop:${SLUG}`, prompt: `REVIEW_RESULT findings=<N> run=${'0'.repeat(16)}`, settings: {}, estimate: estimate(weekly),
  });

  it('dispatches exactly what a grant\'s window has left when more claims arrive at once', async () => {
    grant('review', 10, { budget: 3 });
    const r = rig([]);
    const claims = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => claim(r, n));
    assert.equal((await r.gate.settled()).length, 3);
    assert.equal(listReservations().filter((x) => x.state === 'held').length, 3, 'one reservation for each run in flight');
    r.gate.open();
    const results = await Promise.all(claims);
    assert.equal(results.filter((x) => x.runtimeDispatched).length, 3);
    assert.equal(listRuns().length, 3);
  });

  it('runs a task once however many claims name it at once', async () => {
    grant('review', 10);
    const r = rig([]);
    const claims = [1, 2, 3, 4].map(() => claim(r, 7, 'loop-review-pr7-x-t1'));
    assert.deepEqual(await r.gate.settled(), ['loop-review-pr7-x-t1']);
    r.gate.open();
    assert.equal((await Promise.all(claims)).filter((x) => x.runtimeDispatched).length, 1);
  });

  it('starts one of two that begin together where the window holds one, whatever each asks for', async () => {
    grant('review', 10);
    for (const [a, b] of [[30, 30], [30, 12], [12, 30]] as const) {
      const r = rig([]);
      const claims = [claim(r, a * 100 + b, undefined, a), claim(r, a * 100 + b + 1, undefined, b)];
      const active = await r.gate.settled();
      assert.equal(active.length, 1, `${a}% and ${b}% under a 40% threshold`);
      assert.deepEqual(listReservations().filter((x) => x.state === 'held').map((x) => x.runId), [listRuns().find((run) => run.status === 'running')!.id]);
      r.gate.open();
      assert.deepEqual((await Promise.all(claims)).map((x) => x.outcome.kind).sort(), ['completed', 'quota-waiting']);
    }
  });

  it('reserves no more of the subscription than admission allows', async () => {
    grant('review', 10);
    const r = rig([]);
    // 1% used and 10% a run: the weekly threshold of 40% admits three, with its margins.
    const claims = [1, 2, 3, 4, 5, 6].map((n) => claim(r, n, undefined, 10));
    const active = await r.gate.settled();
    const held = listReservations().filter((x) => x.state === 'held');
    assert.equal(held.length, active.length);
    assert.ok(active.length >= 1 && 1 + active.length * 10 <= 40, `${active.length} runs of 10% were admitted under a 40% threshold`);
    r.gate.open();
    const results = await Promise.all(claims);
    for (const x of results.filter((y) => !y.runtimeDispatched)) assert.equal(x.outcome.kind, 'quota-waiting');
  });
});

describe('stage order and subjects', () => {
  /** One pass's worth of work in five stages; #20's review finds something its fix then works on. */
  function busy(limitRows: string[], onDispatch: (taskId: string) => Promise<void> = () => Promise.resolve()) {
    const store = new FakeStore();
    store.addIssue({ number: 1, labels: ['effort', 'effort:home'] });
    store.addIssue({ number: 8, body: 'unshaped', labels: ['effort:home'] });
    for (const n of [50, 51]) store.addIssue({ number: n, labels: ['type:chore', 'auto', 'shaped', 'effort:home'] });
    reviewable(store, 20, 21, 22, 40);
    store.addComment(22, signedReviewMarker({ sha: SHA('head-22'), findings: 2, independent: true, reviewer: 'x', bodyDigest: EMPTY_BODY }));
    store.addComment(40, signedReviewMarker({ sha: SHA('head-40'), findings: 0, independent: true, reviewer: 'x', bodyDigest: EMPTY_BODY }));
    const order: string[] = [];
    const commands = new FakeCommands(async (input) => {
      order.push(input.taskId.replace(/-[0-9a-f]{8}/, ''));
      await onDispatch(input.taskId);
      const pr = /^loop-review-pr(\d+)-/.exec(input.taskId)?.[1];
      return writing(() => (pr ? `REVIEW_RESULT head=${SHA(`head-${pr}`)} findings=${pr === '20' ? 1 : 0} run=${runToken(input.prompt)}` : `text for ${input.taskId}`))(input);
    });
    const repo = new FakeRepo(fixtureStoreConfig({ typeRows: ['| `type:chore` | 5 |'], limitRows }),
      { 'origin/ticket/20': SHA('head-20'), 'origin/ticket/22': SHA('head-22') });
    return { order, store, deps: { store, repo, commands, rules: fixtureRules() } };
  }

  it('with one run at a time and one sweep, takes the decisions the loop took before runs could overlap', async () => {
    const b = busy(['| sweep runs per pass | 1 |']);
    await runPass(b.deps, { dryRun: false });
    // The order the pass had before concurrent runs, recorded from it: a review and the fix it calls for in one pass.
    assert.deepEqual(b.order, [
      'loop-shape-8', 'loop-assess-1', 'loop-sweep-50', 'loop-review-pr20-t1', 'loop-review-pr21-t1',
      'loop-fix-pr20', 'loop-fix-pr22', 'loop-merge-pr21', 'loop-merge-pr40',
    ]);
  });

  it('gives a pull request under review no later-stage run, and says why', async () => {
    const gate = new Gate();
    const b = busy(['| concurrent runs | 10 |'], (taskId) => gate.pass(taskId));
    // Reviewed clean once, then edited: the merge stage would pick #40 up while its review is in flight.
    const pull = b.store.pulls.find((p) => p.number === 40)!;
    b.store.addComment(40, signedReviewMarker({ sha: pull.headRefOid, findings: 0, independent: false, reviewer: 'same', bodyDigest: EMPTY_BODY }));
    const pass = runPass(b.deps, { dryRun: false });
    const active = await gate.settled();
    gate.open();
    const report = await pass;
    assert.ok(active.some((t) => t.startsWith('loop-review-pr40')));
    assert.ok(!active.some((t) => t.startsWith('loop-merge-pr40')));
    const subjects = active.map((t) => /(?:pr|shape-|assess-|sweep-)(\d+)/.exec(t)![1]);
    assert.equal(new Set(subjects).size, subjects.length, 'no subject has two runs');
    assert.equal(result(report, 'merge', 'PR #40').reason, 'a run for this subject is in flight');
  });

  it('holds a pull request on a ticket\'s branch while a run for that ticket is in flight', async () => {
    const r = rig(['| concurrent runs | 5 |']);
    for (const stage of ['shape', 'review']) grant(stage, 5);
    r.store.addIssue({ number: 8, body: 'unshaped', labels: ['type:chore', 'effort:home'] });
    r.store.addPull({ number: 60, headRefName: 'ticket/8', headRefOid: SHA('head-60') });
    reviewable(r.store, 20);
    const pass = runPass(r.deps, only('shape', 'review'));
    const active = await r.gate.settled();
    r.gate.open();
    const report = await pass;
    assert.deepEqual(active.map((t) => t.split('-').slice(0, 3).join('-')), ['loop-shape-8', 'loop-review-pr20']);
    assert.equal(result(report, 'review', 'PR #60').reason, 'a run for this subject is in flight');
  });

  it('starts no run planned from what a pull request was before its run ended', async () => {
    const store = new FakeStore();
    reviewable(store, 22);
    // Reviewed by its author's own family, with findings: due an independent review, and due a fix.
    store.addComment(22, signedReviewMarker({ sha: SHA('head-22'), findings: 2, independent: false, reviewer: 'same', bodyDigest: EMPTY_BODY }));
    store.addPull({ number: 30, headRefName: 'feature/x', headRefOid: SHA('head-30'), author: 'ann', labels: ['apply-comment'] });
    let endReview!: () => void;
    const held = new Promise<void>((end) => { endReview = end; });
    const order: string[] = [];
    const commands = new FakeCommands(async (input) => {
      order.push(input.taskId.replace(/-[0-9a-f]{8}/, ''));
      if (input.taskId.startsWith('loop-review-pr22')) await held;
      return writing(() => `REVIEW_RESULT head=${SHA('head-22')} findings=0 run=${runToken(input.prompt)}`)(input);
    });
    // Planning the fix stage reads #22's comments, then who labelled #30; the review of #22 ends, clean, in between.
    store.labelActor = async () => { endReview(); await new Promise((done) => setTimeout(done, 30)); return 'someone-else'; };
    const repo = new FakeRepo(fixtureStoreConfig({ typeRows: ['| `type:chore` | 5 |'], limitRows: ['| concurrent runs | 5 |'] }), { 'origin/ticket/22': SHA('head-22') });
    const report = await runPass({ store, repo, commands, rules: fixtureRules() }, only('review', 'fix'));
    assert.deepEqual(order, ['loop-review-pr22-t1']);
    assert.equal(result(report, 'fix', 'PR #22').reason, 'a run for this subject is in flight');
  });

  it('records the same outcome whatever order the runs end in', async () => {
    /** Comment ids that depend on the subject alone, as the recorded text names them. */
    const steady = (store: FakeStore): void => {
      const seen = new Map<number, number>();
      const plain = store.addComment.bind(store);
      store.addComment = (n, body, author) => {
        const c = plain(n, body, author);
        seen.set(n, (seen.get(n) ?? 0) + 1);
        c.id = n * 1000 + seen.get(n)!;
        return c;
      };
    };
    let seed = 20261221;
    const random = (): number => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed / 2 ** 32; };
    const outcome = async (pick: (active: string[]) => string): Promise<{ recorded: string; ended: string[] }> => {
      const ended: string[] = [];
      const waiting = new Map<string, () => void>();
      const b = busy(['| concurrent runs | 10 |'], (taskId) => new Promise<void>((resolve, reject) => {
        waiting.set(taskId, () => (taskId.startsWith('loop-review-pr21') ? reject(new Error('the runtime broke')) : resolve()));
      }));
      steady(b.store);
      const at = new Date('2026-12-21T12:00:00Z');
      const pass = runPass({ ...b.deps, now: () => at }, { dryRun: false });
      let over = false;
      void pass.then(() => { over = true; });
      // Every stage is planned while everything is in flight, so the planning events are the same each time.
      while (waiting.size < 8) await new Promise((r) => setImmediate(r));
      for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
      assert.equal(waiting.size, 8);
      while (!over) {
        if (waiting.size > 0) {
          const next = pick([...waiting.keys()]);
          ended.push(next);
          waiting.get(next)!();
          waiting.delete(next);
        }
        await new Promise((r) => setImmediate(r));
      }
      const report = await pass;
      const bySubject: Record<number, string[]> = {};
      for (const w of b.store.writes) (bySubject[w.target > 1000 ? Math.floor(w.target / 1000) : w.target] ??= []).push(`${w.kind} ${w.body ?? ''}`);
      const { passId, ...told } = report;
      const text = JSON.stringify({ told, bySubject, faults: readState(SLUG).faults, streaks: readState(SLUG).streaks })
        .replaceAll(passId, 'PASS').replaceAll(/run=[0-9a-f]{16}/g, 'run=TOKEN').replaceAll(/[0-9a-f]{8}-[0-9a-f-]{27}/g, 'UUID').replaceAll(/\n?\s+at [^\\]*/g, '');
      box.cleanup();
      box = sandbox();
      writeFloor(FIXTURE_FLOOR);
      return { recorded: text, ended };
    };
    const first = await outcome((active) => active[0]!);
    assert.match(first.recorded, /the runtime broke/);
    const orders = new Set([first.ended.join()]);
    for (let i = 0; i < 260; i++) {
      const next = await outcome((active) => active[Math.floor(random() * active.length)]!);
      orders.add(next.ended.join());
      assert.equal(next.recorded, first.recorded, `ended in the order ${next.ended.join(', ')}`);
    }
    assert.ok(orders.size >= 200, `${orders.size} different orders over runs of ${new Set(first.ended.map((t) => t.split('-')[1])).size} stages`);
  });
});

describe('the loop\'s writes', () => {
  /** A store whose writes take time, and which fails a write to a subject another write is still changing. */
  class SlowStore extends FakeStore {
    private writing = new Set<number>();
    overlaps: number[] = [];
    acrossSubjects = 0;
    private async slowly<T>(subject: number, write: () => Promise<T>): Promise<T> {
      if (this.writing.has(subject)) this.overlaps.push(subject);
      if (this.writing.size > 0) this.acrossSubjects++;
      this.writing.add(subject);
      await new Promise((r) => setTimeout(r, 3));
      try { return await write(); } finally { this.writing.delete(subject); }
    }
    override createComment(n: number, body: LoopComment): Promise<number> { return this.slowly(n, () => super.createComment(n, body)); }
    override addLabel(on: LabelSubject, label: string): Promise<void> { return this.slowly(on.number, () => super.addLabel(on, label)); }
    override removeLabel(on: LabelSubject, label: string): Promise<void> { return this.slowly(on.number, () => super.removeLabel(on, label)); }
  }

  it('to one subject never overlap, while different subjects\' do', async () => {
    const store = new SlowStore();
    const r = rig(['| concurrent runs | 10 |', '| sweep runs per pass | 5 |'], store);
    for (const stage of ['sweep', 'review', 'fix', 'merge']) grant(stage, 10);
    r.gate.open();
    for (const n of [50, 51, 52]) store.addIssue({ number: n, labels: ['type:chore', 'auto', 'shaped', 'effort:home'] });
    reviewable(store, 1, 2, 3, 4, 5);
    await runPass(r.deps, { dryRun: false });
    assert.deepEqual(store.overlaps, []);
    assert.ok(store.acrossSubjects > 0, 'the fixture did write to several subjects at once');
  });
});

describe('a write that acts on what was just read', () => {
  it('is marked never to be tried late: a claim, an acceptance, a close; what a run produced is not', async () => {
    const atOnce = new Map<number, boolean>();
    const store = new (class extends FakeStore {
      override createComment(n: number, body: LoopComment, how?: WriteOptions): Promise<number> {
        atOnce.set(n, how?.retry === false);
        return super.createComment(n, body);
      }
    })();
    const r = rig([], store);
    for (const stage of ['sweep', 'review']) grant(stage, 5);
    r.gate.open();
    for (const n of [50, 70]) store.addIssue({ number: n, labels: ['type:chore', 'auto', 'shaped', 'effort:home'] });
    store.closedPulls.push({ ...store.addPull({ number: 71, headRefName: 'ticket/70', headRefOid: SHA('head-71') }), state: 'MERGED', mergedAt: new Date().toISOString() });
    store.pulls.pop();
    reviewable(store, 20);
    store.addPull({ number: 30, headRefName: 'feature/x', headRefOid: SHA('head-30'), isDraft: true, labels: ['accept-findings'] });
    await runPass(r.deps, only('sweep', 'review', 'close'));
    assert.deepEqual(Object.fromEntries(atOnce), { 20: false, 30: true, 50: true, 70: true });
  });
});

describe('work that a person withdrew while it waited for its turn', () => {
  /** Hold the first run until `change` is made, then let every run go. */
  const meanwhile = async (r: Rig, stage: Parameters<typeof only>[0], change: () => void): ReturnType<typeof runPass> => {
    const pass = runPass(r.deps, only(stage));
    assert.equal((await r.gate.settled()).length, 1);
    change();
    r.gate.open();
    return pass;
  };
  const one = <T extends { number: number }>(list: T[], n: number): T => list.find((x) => x.number === n)!;
  const commented = (r: Rig, n: number): number => r.store.writes.filter((w) => w.kind === 'comment' && w.target === n).length;
  const started = (r: Rig): string[] => [...r.pi.started, ...r.claude.started];

  for (const [name, rows, slots, turns] of [
    ['both rows missing', [], 5, 3], ['five at once and a grant of one', ['| concurrent runs | 5 |', '| sweep runs per pass | 7 |'], 1, 7],
  ] as const) {
    it(`gets no claim and no run in the sweep, with ${name}`, async () => {
      const edited = { createdAt: '2026-01-01T00:00:00Z', openedBy: 'operator', openedByCollaborator: true, renames: [], events: [{ type: 'labeled' as const, label: 'auto', actor: 'operator', at: '2026-01-02T00:00:00Z' }],
        edits: [{ at: '2026-01-03T00:00:00Z', editor: 'stranger' }] };
      const ways: Array<[string, (r: Rig, n: number) => void, RegExp]> = [
        ['auto taken off', (r, n) => { const i = one(r.store.issues, n); i.labels = i.labels.filter((l) => l !== 'auto'); }, /lost `auto`/],
        ['closed', (r, n) => { one(r.store.issues, n).state = 'CLOSED'; }, /was closed/],
        ['assigned', (r, n) => { one(r.store.issues, n).assignees.push('someone'); }, /was assigned to someone/],
        ['HUMAN', (r, n) => { one(r.store.issues, n).labels.push('HUMAN'); }, /got `HUMAN`/],
        ['text changed', (r, n) => { one(r.store.issues, n).body = 'something else'; }, /had its text changed/],
        ['edited and put back', (r, n) => { r.store.histories.set(n, edited); }, /the grant of #\d+ stopped covering it .*changed by stranger/],
        ['not readable', (r, n) => { const read = r.store.ticketText.bind(r.store); r.store.ticketText = (m) => (m === n ? Promise.reject(new Error('HTTP 502')) : read(m)); }, /could not be read again \(HTTP 502\)/],
        ['gone', (r, n) => { const read = r.store.issue.bind(r.store); r.store.issue = (m) => (m === n ? Promise.resolve(undefined) : read(m)); }, /#\d+ could not be read again/],
      ];
      for (let at = 0; at < ways.length; at += turns - 1) {
        const now = ways.slice(at, at + turns - 1);
        box.cleanup();
        box = sandbox();
        writeFloor(FIXTURE_FLOOR);
        grant('sweep', slots);
        const r = rig([...rows]);
        for (let n = 50; n < 50 + turns; n++) r.store.addIssue({ number: n, labels: ['type:chore', 'auto', 'shaped', 'effort:home'] });
        const report = await meanwhile(r, 'sweep', () => now.forEach(([, change], i) => change(r, 51 + i)));
        const others = Array.from({ length: turns - 1 - now.length }, (_, i) => `loop-sweep-${51 + now.length + i}`);
        assert.deepEqual(started(r), ['loop-sweep-50', ...others], now.map(([way]) => way).join());
        now.forEach(([way,, says], i) => {
          const item = result(report, 'sweep', `#${51 + i}`);
          assert.deepEqual([item.decision, commented(r, 51 + i)], ['skip', 0], way);
          assert.match(item.result!, says, way);
        });
        assert.deepEqual(report.faults, []);
      }
    });
  }

  it('gets no review, no fix and no merge check', async () => {
    const ways: Array<[string, (r: Rig, n: number) => void, RegExp]> = [
      ['HUMAN', (r, n) => { one(r.store.pulls, n).labels = ['HUMAN']; }, /got `HUMAN`/],
      ['HUMAN on the ticket', (r, n) => { one(r.store.issues, n).labels.push('HUMAN'); }, /got `HUMAN`/],
      ['a lower stop-line', (r, n) => { one(r.store.issues, n).labels = ['effort:home', 'type:held']; }, /stop-line of PR #\d+ came down to 1/],
      ['closed', (r, n) => { one(r.store.pulls, n).state = 'CLOSED'; }, /was closed/],
      ['draft', (r, n) => { one(r.store.pulls, n).isDraft = true; }, /became a draft/],
      ['pushed to', (r, n) => { one(r.store.pulls, n).headRefOid = SHA('another'); r.store.branchHeads.set(`ticket/${n}`, SHA('another')); }, /changed/],
      ['not readable', (r, n) => { const read = r.store.pull.bind(r.store); r.store.pull = (m) => (m === n ? Promise.reject(new Error('HTTP 502')) : read(m)); }, /could not be read again \(HTTP 502\)/],
    ];
    for (const stage of ['review', 'fix', 'merge'] as const) for (const [way, change, says] of ways) {
      box.cleanup();
      box = sandbox();
      writeFloor(FIXTURE_FLOOR);
      grant(stage, 1);
      const r = rig(['| concurrent runs | 5 |']);
      r.deps.repo = new FakeRepo(fixtureStoreConfig({ typeRows: ['| `type:chore` | 5 |', '| `type:held` | 1 |'], limitRows: ['| concurrent runs | 5 |'] }), { 'origin/ticket/1': SHA('head-1'), 'origin/ticket/2': SHA('head-2') });
      reviewable(r.store, 1, 2);
      for (const n of [1, 2]) {
        r.store.addIssue({ number: n, labels: ['type:chore', 'effort:home'] });
        if (stage !== 'review') r.store.addComment(n, signedReviewMarker({ sha: SHA(`head-${n}`), findings: stage === 'fix' ? 1 : 0, independent: true, reviewer: 'x', bodyDigest: EMPTY_BODY }));
      }
      const before = r.store.writes.length;
      const report = await meanwhile(r, stage, () => change(r, 2));
      assert.deepEqual(started(r).filter((t) => /pr2-/.test(t)), [], `${stage}, ${way}`);
      assert.equal(started(r).length, 1, `${stage}, ${way}`);
      assert.match(result(report, stage, 'PR #2').result!, says, `${stage}, ${way}`);
      assert.deepEqual(r.store.writes.slice(before).filter((w) => w.target === 2), [], `${stage}, ${way}`);
    }
  });

  it('gets no fix for findings a person answered, or an instruction they took back', async () => {
    const ways: Array<[string, string[], (r: Rig, asked: number) => void, RegExp]> = [
      ['findings accepted', [], (r) => { one(r.store.pulls, 2).labels!.push('accept-findings'); }, /got `accept-findings`/],
      ['grant taken off', [], (r) => { const i = one(r.store.issues, 2); i.labels = i.labels.filter((l) => l !== 'auto'); }, /the grant of #2 stopped covering it/],
      ['label taken back', ['apply-comment'], (r) => { one(r.store.pulls, 2).labels = []; }, /lost `apply-comment`/],
      ['comment rewritten', ['apply-comment'], (r, asked) => { r.store.commentsBy.get(2)!.find((x) => x.id === asked)!.body = 'never mind'; }, /was changed or deleted/],
    ];
    for (const [way, labels, change, says] of ways) {
      box.cleanup();
      box = sandbox();
      writeFloor(FIXTURE_FLOOR);
      grant('fix', 1);
      const r = rig(['| concurrent runs | 5 |']);
      r.deps.repo = new FakeRepo(fixtureStoreConfig({ typeRows: ['| `type:chore` | 5 |'], limitRows: ['| concurrent runs | 5 |'] }), { 'origin/ticket/1': SHA('head-1'), 'origin/ticket/2': SHA('head-2') });
      reviewable(r.store, 1, 2);
      for (const n of [1, 2]) {
        r.store.addIssue({ number: n, labels: ['type:chore', 'auto', 'effort:home'] });
        r.store.addComment(n, signedReviewMarker({ sha: SHA(`head-${n}`), findings: 1, independent: true, reviewer: 'x', bodyDigest: EMPTY_BODY }));
      }
      one(r.store.pulls, 2).labels = [...labels];
      const asked = r.store.addComment(2, 'Please rename it.').id;
      for (const label of labels) r.store.setLabelActor(2, label, 'operator');
      const report = await meanwhile(r, 'fix', () => change(r, asked));
      assert.equal(started(r).length, 1, way);
      assert.match(result(report, 'fix', 'PR #2').result!, says, way);
    }
  });

  it('is not closed when a person takes the ticket up between the plan and its turn', async () => {
    const r = rig([]);
    for (const n of [1, 2]) {
      r.store.addIssue({ number: n, labels: ['auto', 'effort:home'] });
      r.store.closedPulls.push({ number: 100 + n, title: 't', headRefName: `ticket/${n}`, sameRepo: true, headRefOid: SHA('m'), baseRefName: 'dev', isDraft: false, body: '', author: 'operator', labels: [], state: 'MERGED', mergedAt: '2026-01-01T00:00:00Z' });
    }
    const close = r.store.closeIssue.bind(r.store);
    r.store.closeIssue = (n, reason) => { one(r.store.issues, 2).labels.push('HUMAN'); return close(n, reason); };
    const report = await runPass(r.deps, only('close'));
    assert.deepEqual([one(r.store.issues, 1).state, one(r.store.issues, 2).state], ['CLOSED', 'OPEN']);
    assert.match(result(report, 'close', '#2').result!, /got `HUMAN`/);
    assert.equal(commented(r, 2), 0);
  });

  /** A check run that passes. */
  const passes = (input: DispatchInput): undefined => {
    writeFileSync(join(input.evidenceDir, 'claude-local-stdout.json'), JSON.stringify({ result: '## check-pr: PASS' }));
  };
  /** Pull request #1, reviewed clean. */
  const mergeable = (store: FakeStore): void => {
    store.addPull({ number: 1, headRefOid: SHA('head-1') });
    store.addIssue({ number: 1, labels: ['type:chore', 'effort:home'] });
    store.addComment(1, signedReviewMarker({ sha: SHA('head-1'), findings: 0, independent: true, reviewer: 'x', bodyDigest: EMPTY_BODY }));
  };

  it('is not merged when a person takes it over while its check runs', async () => {
    grant('merge', 1);
    const r = rig([]);
    r.pi.answer = r.claude.answer = passes;
    mergeable(r.store);
    const report = await meanwhile(r, 'merge', () => { one(r.store.issues, 1).labels.push('HUMAN'); });
    assert.match(result(report, 'merge', 'PR #1').result!, /^checked, not merged: .*got `HUMAN`/);
    assert.deepEqual(r.store.writes, []);
  });

  it('raises a fault when GitHub does not say whether a checked pull request still stands', async () => {
    for (const what of ['pull', 'issue'] as const) {
      box.cleanup();
      box = sandbox();
      writeFloor(FIXTURE_FLOOR);
      grant('merge', 1);
      const r = rig([]);
      r.pi.answer = r.claude.answer = passes;
      mergeable(r.store);
      const report = await meanwhile(r, 'merge', () => { Object.assign(r.store, { [what]: () => Promise.reject(new Error('HTTP 502')) }); });
      const fault = report.faults.find((f) => f.subject === 'PR #1')!;
      assert.equal(fault.kind, 'error', what);
      assert.match(fault.evidence, /checked, not merged: .*could not be read again/, what);
      assert.deepEqual(r.store.writes.filter((w) => w.kind === 'merge'), [], what);
    }
  });

  it('gets no draft, no shape review and no assessment', async () => {
    const taken = (r: Rig, n: number): void => { one(r.store.issues, n).labels.push('loop:needs-human'); };
    grant('shape', 1);
    const shape = rig(['| concurrent runs | 5 |']);
    shape.deps.repo = new FakeRepo(fixtureStoreConfig({ limitRows: ['| concurrent runs | 5 |'] }).replace('| shape runs per pass | 1 |', '| shape runs per pass | 3 |'));
    for (const n of [7, 8]) shape.store.addIssue({ number: n, body: 'unshaped', labels: ['effort:home'] });
    const drafted = await meanwhile(shape, 'shape', () => taken(shape, 8));
    assert.equal(started(shape).length, 1);
    assert.match(result(drafted, 'shape', '#8').result!, /#8 got `loop:needs-human`/);
    assert.equal(commented(shape, 8), 0);

    grant('assess', 1);
    const assess = rig(['| concurrent runs | 5 |']);
    for (const [tracking, ticket, effort] of [[1, 11, 'home'], [2, 12, 'work']] as const) {
      assess.store.addIssue({ number: tracking, labels: ['effort', `effort:${effort}`] });
      assess.store.addIssue({ number: ticket, labels: [`effort:${effort}`] });
    }
    const assessed = await meanwhile(assess, 'assess', () => { one(assess.store.issues, 2).labels.push('HUMAN'); });
    assert.equal(started(assess).length, 1);
    assert.match(result(assessed, 'assess', '#2 (effort:work)').result!, /#2 got `HUMAN`/);
    assert.equal(commented(assess, 2), 0);
  });

  it('keeps the label of a pull request GitHub did not give back, and shows the new one where a person took it over', async () => {
    grant('review', 1);
    const r = rig(['| concurrent runs | 5 |']);
    reviewable(r.store, 1, 2, 3);
    for (const p of r.store.pulls) p.labels = ['loop:working'];
    const read = r.store.pull.bind(r.store);
    const pass = runPass(r.deps, { dryRun: false });
    await r.gate.settled();
    r.store.pull = (n) => (n === 2 ? Promise.reject(new Error('HTTP 502')) : read(n));
    one(r.store.pulls, 3).labels!.push('HUMAN');
    r.gate.open();
    await pass;
    assert.deepEqual(one(r.store.pulls, 2).labels, ['loop:working']);
    assert.deepEqual(one(r.store.pulls, 3).labels, ['HUMAN', 'loop:skipped']);
  });
});

describe('reviews sized before they queue', () => {
  const BANDS = ['| pi-local | model-other-1 | low | 100 | 5 | 20 | 3 |', '| pi-local | model-other-1 | medium | 1000 | 20 | 30 | 5 |'];
  const sizes: Array<[number, number]> = [[1, 40], [2, 400], [3, 4000]];
  const ref = (n: number): string => `+refs/pull/${n}/head:refs/remotes/origin/pr/${n}`;
  const sized = (): Rig & { repo: FakeRepo } => {
    grant('review', 1);
    const r = rig([]);
    const repo = new FakeRepo(fixtureStoreConfig({ typeRows: ['| `type:chore` | 5 |'], limitRows: ['| concurrent runs | 5 |'], effortBandRows: BANDS }));
    for (const [n, lines] of sizes) repo.sizes.set(SHA(`head-${n}`), { lines, files: 2 });
    reviewable(r.store, 1, 2, 3);
    r.deps.repo = repo;
    return { ...r, repo };
  };

  it('each run at the effort and bounds its own size gave it, however long it waited, and its comment says so', async () => {
    const r = sized();
    const reserved: number[] = [];
    const dispatch = r.pi.dispatch.bind(r.pi);
    r.pi.dispatch = (input) => { reserved.push(listReservations().find((x) => x.taskId === input.taskId)!.estimate.weeklyPercent); return dispatch(input); };
    const pass = runPass(r.deps, only('review'));
    assert.deepEqual(await r.gate.settled(), [task(1)], 'the other two wait for the grant');
    r.gate.open();
    await pass;
    const runs = [1, 2, 3].map((n) => listRuns().find((run) => run.taskId === task(n))!);
    assert.deepEqual(runs.map((run) => run.settings.requested.effort), ['low', 'medium', 'high']);
    assert.deepEqual(reserved, [3, 5, 1]);
    for (const [n, effort] of [[1, 'low'], [2, 'medium'], [3, 'high']] as const) {
      assert.ok(r.store.commentsBy.get(n)!.some((x) => x.body.includes(`model-other-1·${effort}`)), `PR #${n}`);
    }
    assert.equal(r.repo.sized.length, 3, 'a review that waited is not sized again');
  });

  it('by one fetch for all of them, before any run starts, and one by one where a ref cannot be fetched', async () => {
    const r = sized();
    r.gate.open();
    await runPass(r.deps, { dryRun: true, stages: ['review'] });
    assert.deepEqual(r.repo.fetched.filter((refs) => refs.some((x) => x.includes('/pull/'))), [[1, 2, 3].map(ref)]);

    const lost = sized();
    lost.repo.unfetchable.add(ref(2));
    const report = await runPass(lost.deps, { dryRun: true, stages: ['review'] });
    assert.deepEqual([1, 2, 3].map((n) => /changes \d+ lines|size unreadable/.exec(result(report, 'review', `PR #${n}`).reason)![0]), ['changes 40 lines', 'size unreadable', 'changes 4000 lines']);
  });
});

describe('a finished review whose result was lost', () => {
  for (const [slots, atOnce] of [[3, 5], [2, 1]] as const) {
    it(`is recorded once and runs nothing, beside other reviews, with ${slots} runs at once and ${atOnce} on the grant`, async () => {
      grant('review', atOnce, { runtimes: ['pi-local'] });
      const store = new FakeStore();
      const r = rig([`| concurrent runs | ${slots} |`], store);
      r.gate.open();
      reviewable(store, 2);
      const post = store.createComment.bind(store);
      store.createComment = () => Promise.reject(new Error('HTTP 502'));
      assert.match(result(await runPass(r.deps, only('review')), 'review', 'PR #2').result!, /502/);
      store.createComment = post;
      store.pullReviewsBy.set(2, [{ author: 'operator', commitId: SHA('head-2'), submittedAt: new Date().toISOString() }]);
      assert.deepEqual(await store.comments(2), []);

      // Another process of the same installation, as after a restart, with new reviews on either side of the lost one.
      const gate = new Gate();
      const next = rig([`| concurrent runs | ${slots} |`], store, gate);
      reviewable(store, 1, 3);
      const pass = runPass(next.deps, only('review'));
      const active = await gate.settled();
      assert.equal(active[0], task(1));
      const posted = async (): Promise<number> => (await store.comments(2)).filter((x) => x.body.includes('agentsys-review') || /findings=0/.test(x.body)).length;
      assert.equal(await posted(), 1, 'it did not wait for the reviews in flight');
      gate.open();
      const report = await pass;
      assert.match(result(report, 'review', 'PR #2').result!, /retained reply, with no new run/);
      assert.deepEqual(next.pi.started, [task(1), task(3)]);
      const again = await runPass(rig([`| concurrent runs | ${slots} |`], store, gate).deps, only('review'));
      assert.deepEqual([result(again, 'review', 'PR #2').decision, await posted()], ['skip', 1]);
      assert.equal(listRuns().filter((run) => run.taskId === task(2)).length, 1);
    });
  }
});

describe('tickets shaped at the same time', () => {
  const shapes = (store: FakeStore, gate?: Gate): Rig => {
    grant('shape', 5);
    const r = rig(['| concurrent runs | 3 |'], store, gate);
    r.deps.repo = new FakeRepo(fixtureStoreConfig({ limitRows: ['| concurrent runs | 3 |'] }).replace('| shape runs per pass | 1 |', '| shape runs per pass | 3 |'));
    for (const n of [7, 8, 9]) store.addIssue({ number: n, body: `unshaped ${n}`, labels: ['effort:home'] });
    return r;
  };

  it('are each read again after their own run, and one a person decided meanwhile changes nothing for the others', async () => {
    const store = new FakeStore();
    const r = shapes(store);
    const pass = runPass(r.deps, only('shape'));
    const active = await r.gate.settled();
    assert.equal(active.length, 3);
    // #9 ends before the person acts, #8 after, #7 is closed.
    r.gate.release(active.find((t) => t.startsWith('loop-shape-9')));
    await r.gate.settled();
    store.issues.find((i) => i.number === 8)!.labels.push('shaped');
    store.issues.find((i) => i.number === 7)!.state = 'CLOSED';
    r.gate.open();
    const report = await pass;
    assert.deepEqual(await Promise.all([7, 8, 9].map(async (n) => (await store.comments(n)).length)), [0, 0, 1]);
    assert.deepEqual([7, 8, 9].map((n) => result(report, 'shape', `#${n}`).decision), ['skip', 'skip', 'dispatch']);
    assert.match(result(report, 'shape', '#8').result!, /got `shaped` while the run worked/);
    assert.match(result(report, 'shape', '#7').result!, /was closed while the run worked/);
    assert.equal(report.stages[0]!.counts.produced, 1);
  });

  it('get no draft that a rate limit held back until a person had decided', async () => {
    const store = new FakeStore();
    const r = shapes(store);
    r.gate.open();
    const post = store.createComment.bind(store);
    store.createComment = async (n: number, body: LoopComment, how?: WriteOptions) => {
      if (n === 8) {
        assert.equal(await how!.still!(), true);
        store.issues.find((i) => i.number === 8)!.labels.push('shaped');
        assert.equal(await how!.still!(), false);
        throw new Error('HTTP 429; not tried again');
      }
      return post(n, body);
    };
    const report = await runPass(r.deps, only('shape'));
    assert.deepEqual([7, 8, 9].map((n) => result(report, 'shape', `#${n}`).decision), ['dispatch', 'skip', 'dispatch']);
    assert.deepEqual([report.faults, report.stages[0]!.counts.produced], [[], 2]);
  });
});

describe('a stop during a busy pass', () => {
  it('lets three runs finish and be recorded, starts neither queued one, and plans nothing further', async () => {
    const stopping = new AbortController();
    const r = rig(['| concurrent runs | 3 |']);
    grant('review', 10);
    grant('merge', 10);
    reviewable(r.store, 1, 2, 3, 4, 5);
    const pass = runPass({ ...r.deps, signal: stopping.signal }, only('review', 'merge'));
    assert.deepEqual(await r.gate.settled(), [task(1), task(2), task(3)]);
    stopping.abort();
    r.gate.open();
    const report = await pass;
    assert.deepEqual(r.pi.started, [task(1), task(2), task(3)]);
    assert.deepEqual(report.stages.map((s) => s.stage), ['review']);
    assert.deepEqual(report.stages[0]!.items.map((i) => i.produced), [true, true, true, false, false]);
    for (const n of [4, 5]) assert.equal(result(report, 'review', `PR #${n}`).result, 'not started: the loop was asked to stop');
    assert.deepEqual(listRuns().map((run) => run.status), ['completed', 'completed', 'completed']);
    assert.equal(listReservations().filter((x) => x.state === 'held').length, 0);
  });

  it('that arrives as a sweep is about to claim its run starts no model and leaves nothing behind', async () => {
    grant('sweep', 5);
    const stopping = new AbortController();
    const r = rig([]);
    r.gate.open();
    r.store.addIssue({ number: 50, labels: ['type:chore', 'auto', 'shaped', 'effort:home'] });
    const dispatch = r.deps.commands.dispatch.bind(r.deps.commands);
    r.deps.commands.dispatch = (input) => {
      for (const runtime of [r.pi, r.claude]) {
        const read = runtime.readUsage.bind(runtime);
        // The last thing a dispatch waits for before its claim.
        runtime.readUsage = () => { stopping.abort(); return read(); };
      }
      return dispatch(input);
    };
    const report = await runPass({ ...r.deps, signal: stopping.signal }, only('sweep'));
    assert.equal(stopping.signal.aborted, true);
    assert.deepEqual([r.pi.started, r.claude.started, listRuns(), listReservations()], [[], [], [], []]);
    assert.deepEqual(await r.store.comments(50), [], 'the ticket is not left claimed');
    assert.equal(result(report, 'sweep', '#50').result, 'not started: the loop was asked to stop');
  });

  it('between two reviewers reports the one that ran', async () => {
    grant('review', 5);
    const stopping = new AbortController();
    const r = rig([]);
    r.gate.open();
    endsEarly(r.pi, task(1));
    const dispatch = r.pi.dispatch.bind(r.pi);
    r.pi.dispatch = (input) => { stopping.abort(); return dispatch(input); };
    reviewable(r.store, 1);
    const report = await runPass({ ...r.deps, signal: stopping.signal }, only('review'));
    assert.deepEqual([r.pi.started.length, r.claude.started.length], [1, 0]);
    assert.match(result(report, 'review', 'PR #1').result!, new RegExp(`^nothing more was started, because the loop was asked to stop; ${task(1)} already ran .*the runtime is not signed in`));
  });
});

/* docs/adr/20261221-sweep-works-several-tickets-a-pass.md */
describe('how many tickets the sweep works', () => {
  const swept = async (limitRows: string[]): Promise<{ tasks: string[]; reasons: string[]; dirs: string[] }> => {
    const store = new FakeStore();
    for (const n of [50, 51, 52, 53, 54, 55]) store.addIssue({ number: n, labels: ['type:chore', 'auto', 'shaped', 'effort:home'] });
    store.addComment(54, '<!-- fixture-claim -->\nClaimed by: fixture-loop');
    const commands = new FakeCommands();
    const repo = new FakeRepo(fixtureStoreConfig({ limitRows }));
    const report = await runPass({ store, commands, repo, rules: fixtureRules() }, only('sweep'));
    return {
      tasks: commands.dispatched.map((d) => d.taskId), dirs: commands.dispatched.map((d) => d.repoPath!),
      reasons: report.stages[0]!.items.filter((i) => i.decision === 'skip').map((i) => `${i.ref} ${i.reason}`),
    };
  };

  it('is three without the row: the interrupted one first, then the oldest, each in its own worktree', async () => {
    const { tasks, reasons, dirs } = await swept([]);
    assert.deepEqual(tasks, ['loop-sweep-54', 'loop-sweep-50', 'loop-sweep-51']);
    assert.deepEqual(reasons, [52, 53, 55].map((n) => `#${n} 3 tickets per pass; #54, #50, #51 go first`));
    assert.equal(new Set(dirs).size, 3);
  });

  it('is what the row says', async () => {
    const one = await swept(['| sweep runs per pass | 1 |']);
    assert.deepEqual(one.tasks, ['loop-sweep-54']);
    assert.equal(one.reasons[0], '#50 one ticket per pass; #54 goes first');
    assert.deepEqual((await swept(['| sweep runs per pass | 5 |'])).tasks, [54, 50, 51, 52, 53].map((n) => `loop-sweep-${n}`));
  });
});
