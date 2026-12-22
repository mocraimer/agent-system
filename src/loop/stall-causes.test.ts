import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { DispatchCommandResult, DispatchTaskInput } from '../commands.js';
import { setPaused } from '../console/pauses.js';
import { card } from '../console/testkit.js';
import type { WindowVerdict } from '../core/admission.js';
import type { DispatchRequest, RuntimeId } from '../core/authority.js';
import { writeFloor } from '../core/floor.js';
import { writeJson } from '../core/store.js';
import { sandbox } from '../core/testkit.js';
import type { Sandbox } from '../core/testkit.js';
import { saveScorecard } from '../eval/scorecard.js';
import { causeKey, refusalCauses } from './causes.js';
import type { BlockCause } from './causes.js';
import { GitRepo } from './git.js';
import { renderReviewMarker } from './markers.js';
import { loopDir, readState, runPass } from './pass.js';
import type { PassDeps } from './pass.js';
import { REVIEW_AGAIN_LABEL } from './labels.js';
import type { PassReport } from './supervisor.js';
import { promptDigest } from './prompts.js';
import { classify, faultFingerprint, faultTitle, renderStatus, stageReport } from './supervisor.js';
import { completed, FakeCommands, FakeRepo, FakeStore, FIXTURE_FLOOR, fixtureRules, fixtureStoreConfig, outputFileIn, replied, runToken, SHA } from './testkit.js';
import { noOption } from './context.js';

// Ticket #12: a stall names its cause, and a wait with a known end raises no alarm.
// The refusal texts below are the ones recorded in the operator's pass logs of
// 2026-11-06 and 2026-11-11, fed in word for word.
const FIVE_HOUR_REFUSAL = 'Job does not fit the five-hour window: needs 4.0%, -45.0% available (threshold 60%, used 100%, reserved 0.0%, margin 5%).';
const WEEKLY_REFUSAL = 'Job does not fit the weekly window: needs 4.0%, 2.0% available (threshold 70%, used 56%, reserved 7.0%, margin 5%). 24h ramp has not started: 117.7h to reset.';
const NO_GRANT = 'No active grant covers this work and no approval was supplied.';
const RESET_TEXT = 'Nov 11, 11:30pm (Europe/Athens)';

let box: Sandbox;
beforeEach(() => { box = sandbox(); writeFloor(FIXTURE_FLOOR); });
afterEach(() => box.cleanup());

function verdict(kind: 'five-hour' | 'weekly', over: Partial<WindowVerdict> = {}): WindowVerdict {
  return {
    kind, thresholdPercent: 60, usedPercent: 100, reservedPercent: 0, marginPercent: 5, estimatePercent: 4, availablePercent: -45,
    fits: false, resetsAt: RESET_TEXT, hoursToReset: 3, ...over,
  };
}

function setup(): { store: FakeStore; commands: FakeCommands; d: PassDeps & { store: FakeStore; repo: FakeRepo } } {
  const store = new FakeStore();
  store.addIssue({ number: 1, labels: ['effort', 'effort:home'] });
  store.addIssue({ number: 20, labels: ['type:bug', 'effort:home'] });
  store.addPull({ number: 20, headRefOid: SHA('stall') });
  const commands = new FakeCommands();
  return { store, commands, d: { store, commands, repo: new FakeRepo(), rules: fixtureRules() } };
}

/** The digest a review of the fixture's empty description records. */
const EMPTY_BODY = createHash('sha256').update('').digest('hex');
const tier = (runtime: RuntimeId) => ({ runtime, model: 'model-x', effort: 'high' });
/** A review's reply with its own result line. */
const reviewed = (input: DispatchTaskInput, head = input.loop!.head!, findings = 1): string => `Reviewed.\nREVIEW_RESULT head=${head} findings=${findings} run=${runToken(input.prompt)}`;
const issuesOpened = (store: FakeStore) => store.writes.filter((w) => w.kind === 'issue');
const faultTitles = (): string[] => Object.values(readState('example-org/larkspur').faults).map((f) => f.title);

describe('a wait with a known end (ticket #12, points 1 and 2)', () => {
  it('an admission refusal whose window resets ahead waits, names the window and reset, and opens no issue', async () => {
    const { store, commands, d } = setup();
    commands.admission.set('pi-local', { reason: FIVE_HOUR_REFUSAL, windows: [verdict('five-hour')] });
    commands.admission.set('claude-local', { reason: WEEKLY_REFUSAL, windows: [verdict('five-hour', { fits: true }), verdict('weekly', { hoursToReset: 117.7, availablePercent: 2 })] });
    for (let pass = 1; pass <= 3; pass++) {
      const report = await runPass(d, { dryRun: false, stages: ['review'] });
      assert.equal(report.classification, 'waiting', `pass ${pass}`);
      assert.match(report.because, new RegExp(`five-hour window on pi-local resets at ${RESET_TEXT.replace(/[()]/g, '\\$&')}`));
      assert.match(report.because, /weekly window on claude-local resets at/);
      assert.equal(report.because.match(/on pi-local resets at/g)?.length, 1, 'two pi-local tiers waiting on one window say it once');
      assert.equal(readState('example-org/larkspur').streaks.review ?? 0, 0, 'the stall streak does not move');
    }
    assert.equal(commands.ran.length, 0);
    assert.equal(issuesOpened(store).length, 0, 'no fault issue for a wait the design expects');
  });

  it('a missing grant waits the same way, and the status comment names the stage and runtime with no grant', async () => {
    const { store, commands, d } = setup();
    commands.deniedRuntimes.add('pi-local');
    commands.deniedRuntimes.add('claude-local');
    commands.denySummary = () => NO_GRANT;
    let last;
    for (let pass = 1; pass <= 3; pass++) {
      last = await runPass(d, { dryRun: false, stages: ['review'] });
      assert.equal(last.classification, 'waiting', `pass ${pass}`);
      assert.match(last.because, /no grant for review on pi-local/);
    }
    assert.equal(issuesOpened(store).length, 0);
    const status = renderStatus(last!, readState('example-org/larkspur'), 1);
    assert.match(status, /Stages with no grant \(stage on runtime\): review on claude-local, review on pi-local/);
  });

  it('a same-family review waiting for an independent tier whose window resets ahead waits too', async () => {
    const { store, commands, d } = setup();
    const head = SHA('stall');
    const { id } = store.addComment(20, renderReviewMarker({ sha: head, findings: 0, independent: false, reviewer: 'model-same', bodyDigest: EMPTY_BODY }));
    commands.loops.push({ taskId: 'earlier', record: { wrote: `comment ${id}` } });
    commands.admission.set('pi-local', { reason: WEEKLY_REFUSAL, windows: [verdict('weekly', { hoursToReset: 117.7 })] });
    for (let pass = 1; pass <= 3; pass++) {
      const report = await runPass(d, { dryRun: false, stages: ['review'] });
      assert.match(report.stages[0]!.items[0]!.reason, /no independent tier reachable/);
      assert.equal(report.classification, 'waiting', `pass ${pass}`);
      assert.match(report.because, /weekly window on pi-local resets at/);
    }
    assert.equal(issuesOpened(store).length, 0);
  });

  it('a pull request ready to merge with no merge-dev grant waits on that grant', async () => {
    const { store, commands, d } = setup();
    d.repo = new FakeRepo(fixtureStoreConfig({ typeRows: ['| `type:bug` | 5 |'] }));
    const head = SHA('stall');
    const { id } = store.addComment(20, renderReviewMarker({ sha: head, findings: 0, independent: true, reviewer: 'model-other-1', bodyDigest: EMPTY_BODY }));
    commands.loops.push({ taskId: 'earlier', record: { wrote: `comment ${id}` } });
    commands.deniedActions.add('merge-dev');
    commands.denySummary = () => NO_GRANT;
    let last;
    for (let pass = 1; pass <= 3; pass++) {
      last = await runPass(d, { dryRun: false, stages: ['merge'] });
      assert.match(last.stages[0]!.items[0]!.reason, /no authority for merge-dev/);
      assert.equal(last.classification, 'waiting', `pass ${pass}`);
    }
    assert.equal(issuesOpened(store).length, 0);
    assert.match(renderStatus(last!, readState('example-org/larkspur'), 1), /Stages with no grant \(stage on runtime\): .*merge on (claude|pi)-local/);
  });

  it('the improve stage with no grant, once a day, is a wait and not a stall', () => {
    const choice = { reason: `no authority on claude-local: ${NO_GRANT}`, kind: 'awaiting-approval' as const, reports: [],
      causes: refusalCauses('improve', tier('claude-local'), { kind: 'awaiting-approval', summary: NO_GRANT, by: 'authority', actions: ['review'] }) };
    const report = stageReport({ stage: 'improve', items: [{ ref: 'knob review', decision: { kind: 'dispatch', detail: 'x' }, result: noOption(choice) }], notes: [], faults: [] });
    let streaks = {};
    for (let day = 0; day < 5; day++) {
      const r = classify([report], [], streaks, 2);
      assert.equal(r.classification, 'waiting');
      assert.equal(r.stalls.length, 0);
      streaks = r.streaks;
    }
  });
});

describe('every other cause stalls as today, named (ticket #12, point 3)', () => {
  it('a reset time already past stalls, and the issue title names the stage and the cause', async () => {
    const { commands, d } = setup();
    for (const rt of ['pi-local', 'claude-local']) commands.admission.set(rt, { reason: FIVE_HOUR_REFUSAL, windows: [verdict('five-hour', { hoursToReset: 0 })] });
    assert.equal((await runPass(d, { dryRun: false, stages: ['review'] })).classification, 'blocked');
    const second = await runPass(d, { dryRun: false, stages: ['review'] });
    assert.equal(second.classification, 'stalled');
    const titles = faultTitles();
    assert.ok(titles.some((t) => /^\[loop\] review stalled: review stage — .*five-hour window full on pi-local, reset time passed or unreadable/.test(t)), titles.join('\n'));
  });

  it('no usable reading stalls with its cause in the title', async () => {
    const { commands, d } = setup();
    const missing = 'The claude-max reading has no five-hour window. This subscription is declared to meter five-hour and weekly, and every declared window must be known to admit work.';
    for (const rt of ['pi-local', 'claude-local']) commands.admission.set(rt, { reason: missing, windows: [] });
    await runPass(d, { dryRun: false, stages: ['review'] });
    assert.equal((await runPass(d, { dryRun: false, stages: ['review'] })).classification, 'stalled');
    const titles = faultTitles();
    assert.ok(titles.some((t) => /review stage — .*has no five-hour window/.test(t)), titles.join('\n'));
  });

  it('a runtime that is not ready stalls with the runtime and its cause in the title', async () => {
    const { commands, d } = setup();
    commands.refuse.add('pi-local');
    commands.refuse.add('claude-local');
    await runPass(d, { dryRun: false, stages: ['review'] });
    await runPass(d, { dryRun: false, stages: ['review'] });
    const titles = faultTitles();
    assert.ok(titles.some((t) => /review stage — .*admission on pi-local: pi-local over its threshold/.test(t)), titles.join('\n'));
  });
});

describe('one issue per cause (ticket #12, point 4)', () => {
  const blockedBy = (ref: string, causes: BlockCause[]) => stageReport({
    stage: 'review', notes: [], faults: [],
    items: [{ ref, decision: { kind: 'dispatch', detail: 'review' }, result: { produced: false, summary: 'no tier produced a review', blocked: 'tier unavailable', causes } }],
  });

  it('counts, percentages, timestamps and item order do not change the fingerprint; a different cause gets its own', () => {
    const passOf = (text: string, hours: number, order: string[]) => order.map((ref) => blockedBy(ref,
      refusalCauses('review', tier('pi-local'), { kind: 'quota-waiting', summary: text, by: 'admission', actions: ['review'], windows: [verdict('five-hour', { hoursToReset: hours, availablePercent: -hours })] })));
    const a = classify([...passOf(FIVE_HOUR_REFUSAL, 0, ['PR #20', 'PR #21'])].flatMap((s) => [s]), [], { review: 5 }, 2);
    const changed = FIVE_HOUR_REFUSAL.replace('-45.0%', '-12.5%').replace('used 100%', 'used 97%');
    const b = classify(passOf(changed, 0, ['PR #21', 'PR #20']), [], { review: 9 }, 2);
    const fa = a.stalls.map(faultFingerprint);
    const fb = b.stalls.map(faultFingerprint);
    assert.ok(fa.length > 0);
    assert.deepEqual([...new Set(fa)], [...new Set(fb)], 'same cause, same fingerprint');
    const other = classify([blockedBy('PR #20', refusalCauses('review', tier('pi-local'), { kind: 'setup-blocked', summary: 'Pi did not register "skill:review-pr"; no task prompt was sent.', by: 'readiness', actions: ['review'] }))], [], { review: 5 }, 2);
    assert.notEqual(faultFingerprint(other.stalls[0]!), fa[0], 'a different cause is a different issue');
  });

  it('the same cause over consecutive passes updates one issue even as its numbers move', async () => {
    const { store, commands, d } = setup();
    for (let pass = 0; pass < 4; pass++) {
      const text = FIVE_HOUR_REFUSAL.replace('-45.0%', `-${40 + pass}.0%`);
      for (const rt of ['pi-local', 'claude-local']) commands.admission.set(rt, { reason: text, windows: [verdict('five-hour', { hoursToReset: 0, availablePercent: -40 - pass })] });
      await runPass(d, { dryRun: false, stages: ['review'] });
    }
    assert.equal(issuesOpened(store).length, 2, 'one issue for each runtime\'s window');
    for (const { target } of issuesOpened(store)) {
      assert.equal(store.writes.filter((w) => w.kind === 'update-issue' && w.target === target).length, 2, 'passes 3 and 4 update it');
    }
  });

  it('a stage\'s words before a colon are the cause where it gives no other, whatever follows them', () => {
    const stallOf = (summary: string) => classify([stageReport({
      stage: 'merge', notes: [], faults: [],
      items: [{ ref: 'PR #20', decision: { kind: 'dispatch', detail: 'x' }, result: { produced: false, summary } }],
    })], [], { merge: 5 }, 2).stalls[0]!;
    assert.equal(faultFingerprint(stallOf('no tracking issue: none carries effort:home')), faultFingerprint(stallOf('no tracking issue: two carry effort:home')));
    assert.notEqual(faultFingerprint(stallOf('no tracking issue: x')), faultFingerprint(stallOf('the pull request changed: x')));
  });

  it('an issue title fits GitHub\'s 256 characters however many options failed', () => {
    const title = faultTitle({ stage: 'review', kind: 'stalled', subject: `review stage — ${'a cause; '.repeat(80)}`, detail: '', evidence: '' });
    assert.ok(title.length <= 256, String(title.length));
    assert.match(title, /^\[loop\] review stalled: review stage — a cause; /);
  });

  it('causeKey takes out what varies between passes', () => {
    assert.equal(causeKey('needs 4.0%, -45.0% available at 2026-11-06T10:00:00Z for run_5086dd08d3f6'), causeKey('needs 6.0%, 2.0% available at 2026-11-11T09:30:00Z for run_ab12cd34ef56'));
  });
});

describe('a stall says what each waiting item is waiting on', () => {
  it('lists the item and each ladder tier\'s own reason over three passes', async () => {
    const { store, commands, d } = setup();
    commands.refuse.add('pi-local');
    commands.admission.set('claude-local', { reason: FIVE_HOUR_REFUSAL, windows: [(({ resetsAt: _r, hoursToReset: _h, ...rest }) => rest)(verdict('five-hour'))] });
    for (let pass = 0; pass < 3; pass++) await runPass(d, { dryRun: false, stages: ['review'] });
    const opened = issuesOpened(store);
    assert.equal(opened.length, 2, 'one for each cause');
    const bodies = [...opened.map((w) => String(w.body ?? '')), ...store.writes.filter((w) => w.kind === 'update-issue').map((w) => String(w.body ?? ''))];
    for (const body of bodies) {
      assert.match(body, /PR #20: no tier produced a review/);
      assert.match(body, / {2}- model-other-1·high on pi-local: admission refused on pi-local: pi-local over its threshold/, 'the first tier, by name');
      assert.match(body, / {2}- model-other-2·high on pi-local: admission refused on pi-local: pi-local over its threshold/, 'the second tier, by name');
      assert.match(body, / {2}- model-same·high on claude-local: admission refused on claude-local: Job does not fit the five-hour window: needs 4\.0%, -45\.0% available/, 'the claude-local tier\'s reason, numbers kept');
    }
    assert.match(faultTitle({ stage: 'review', kind: 'stalled', subject: 'review stage — x', detail: '', evidence: '' }), /^\[loop\] review stalled: review stage — x$/);
  });
});

/** A stage's fault issues still open, by title. */
const openTitles = (store: FakeStore, stage: string): string[] => store.issues
  .filter((i) => i.state === 'OPEN' && i.title.startsWith(`[loop] ${stage} stalled`)).map((i) => i.title);
const everOpened = (store: FakeStore, stage: string): string[] => store.issues.filter((i) => i.title.startsWith(`[loop] ${stage} stalled`)).map((i) => i.title);
const bodyOf = (store: FakeStore, title: RegExp): string => store.issues.find((i) => title.test(i.title))?.body ?? '';
const BOTH = ['pi-local', 'claude-local'];
const NOT_READY = ['admission on claude-local: claude-local over its threshold', 'admission on pi-local: pi-local over its threshold'];

describe('a refusal waits only when the reset would let the job in', () => {
  const passes = async (windows: WindowVerdict[], times = 2) => {
    const { store, commands, d } = setup();
    for (const rt of BOTH) commands.admission.set(rt, { reason: WEEKLY_REFUSAL, windows });
    let report;
    for (let i = 0; i < times; i++) report = await runPass(d, { dryRun: false, stages: ['review'] });
    return { store, report: report! };
  };
  const weekly = (over: Partial<WindowVerdict>) => verdict('weekly', { thresholdPercent: 70, usedPercent: 0, hoursToReset: 30, ...over });

  it('stalls when reservations of runs with an unconfirmed end still fill the window after it resets, and names them', async () => {
    const { store, report } = await passes([weekly({ reservedPercent: 64, availablePercent: -1, outstanding: { percent: 64, runs: ['run_aa1', 'run_bb2'] } })]);
    assert.equal(report.classification, 'stalled');
    const titles = openTitles(store, 'review');
    assert.ok(titles.some((t) => /runs with an unconfirmed end hold the weekly window on pi-local/.test(t)), titles.join('\n'));
    const body = bodyOf(store, /pi-local/);
    assert.match(body, /64\.0% held for run_aa1, run_bb2/);
    assert.match(body, /agentsys recover/, 'and what clears them');
  });

  it('waits when the reservations belong to runs still in flight, which end with those runs', async () => {
    const { store, report } = await passes([weekly({ reservedPercent: 64, availablePercent: -1 })], 3);
    assert.equal(report.classification, 'waiting');
    assert.equal(issuesOpened(store).length, 0);
  });

  it('waits when what is outstanding still leaves room for the job after the reset', async () => {
    const { report } = await passes([weekly({ usedPercent: 60, reservedPercent: 61, availablePercent: -56, outstanding: { percent: 61, runs: ['run_aa1'] } })], 3);
    assert.equal(report.classification, 'waiting', '70 - 5 - 61 = 4, and the job needs 4');
  });

  it('stalls on the threshold when the estimate and margin cannot fit an empty window', async () => {
    const { store, report } = await passes([weekly({ thresholdPercent: 8, availablePercent: 3 })]);
    assert.equal(report.classification, 'stalled');
    assert.ok(openTitles(store, 'review').some((t) => /the job's estimate and margin exceed the weekly threshold on pi-local/.test(t)), openTitles(store, 'review').join('\n'));
  });

  it('counts the room after a reset from the threshold before any ramp, which ends at the reset', async () => {
    const { report } = await passes([weekly({ thresholdPercent: 95, baseThresholdPercent: 70, usedPercent: 40, reservedPercent: 62, availablePercent: -12, outstanding: { percent: 62, runs: ['run_aa1'] } })]);
    assert.equal(report.classification, 'stalled');
  });

  it('one window past its reset stalls the option even while another window resets ahead', async () => {
    const { store, report } = await passes([verdict('five-hour', { hoursToReset: 3 }), weekly({ usedPercent: 90, hoursToReset: 0 })]);
    assert.equal(report.classification, 'stalled');
    const titles = openTitles(store, 'review');
    assert.ok(titles.some((t) => /weekly window full on pi-local, reset time passed or unreadable/.test(t)), titles.join('\n'));
    assert.ok(titles.every((t) => !t.includes('five-hour')), 'the window that resets ahead is not the cause');
  });
});

describe('two windows of one option with no known end', () => {
  it('are two causes, and the option\'s reason is listed once in each issue', async () => {
    const { store, commands, d } = setup();
    for (const rt of BOTH) commands.admission.set(rt, { reason: FIVE_HOUR_REFUSAL, windows: [verdict('five-hour', { hoursToReset: 0 }), verdict('weekly', { hoursToReset: 0 })] });
    for (let i = 0; i < 2; i++) await runPass(d, { dryRun: false, stages: ['review'] });
    assert.equal(openTitles(store, 'review').length, 4, openTitles(store, 'review').join('\n'));
    assert.equal(bodyOf(store, /weekly window full on pi-local/).match(/model-other-1·high on pi-local/g)?.length, 1);
  });
});

describe('a pass that could not show a cause says nothing about it', () => {
  const FULL = { dryRun: false };
  const fail = (c: FakeCommands) => { c.admission.clear(); BOTH.forEach((rt) => c.refuse.add(rt)); };
  const wait = (c: FakeCommands) => { c.refuse.clear(); BOTH.forEach((rt) => c.admission.set(rt, { reason: FIVE_HOUR_REFUSAL, windows: [verdict('five-hour')] })); };

  it('fail, fail, wait, wait, fail is one issue throughout', async () => {
    const { store, commands, d } = setup();
    for (const state of [fail, fail, wait, wait, fail]) { state(commands); await runPass(d, FULL); }
    assert.deepEqual(everOpened(store, 'review').map((t) => t.split('— ')[1]).sort(), NOT_READY, 'one for each runtime that is not ready, and no more');
    assert.equal(openTitles(store, 'review').length, 2, 'neither closed while the stage waited');
  });

  it('an item whose action threw keeps its error issue while the item waits', async () => {
    const { store, commands, d } = setup();
    const errors = () => store.issues.filter((i) => i.state === 'OPEN' && i.title === '[loop] review error: PR #20').length;
    commands.onDispatch = () => { throw new Error('the run store is locked'); };
    await runPass(d, FULL);
    assert.equal(errors(), 1);
    for (let i = 0; i < 3; i++) { wait(commands); await runPass(d, FULL); }
    assert.equal(errors(), 1, 'a waiting item was not tried again');
    store.pulls = [];
    for (let i = 0; i < 2; i++) await runPass(d, FULL);
    assert.equal(errors(), 0, 'an item that is gone was');
  });

  it('a stage the operator paused keeps its issue, and its streak, while paused', async () => {
    const { store, commands, d } = setup();
    fail(commands);
    await runPass(d, FULL);
    await runPass(d, FULL);
    const before = readState('example-org/larkspur').streaks.review;
    setPaused('example-org/larkspur', 'review', true, 'octocat');
    for (let i = 0; i < 3; i++) await runPass(d, FULL);
    assert.equal(openTitles(store, 'review').length, 2);
    assert.equal(readState('example-org/larkspur').streaks.review, before);
  });

  it('a cause seen again right after a productive pass keeps its issue while the streak builds up', async () => {
    const { store, commands, d } = setup();
    fail(commands);
    await runPass(d, FULL);
    await runPass(d, FULL);
    commands.refuse.clear();
    commands.onDispatch = (input) => (input.workClass === 'loop-review' ? replied(input, reviewed(input)) : completed(input));
    const productive = await runPass(d, FULL);
    assert.equal(productive.stages.find((s) => s.stage === 'review')!.counts.produced, 1);
    fail(commands);
    store.pulls[0]!.headRefOid = SHA('pushed again');
    await runPass(d, FULL);
    await runPass(d, FULL);
    assert.deepEqual(everOpened(store, 'review').map((t) => t.split('— ')[1]).sort(), NOT_READY, 'the one productive pass is the only absent one');
  });

  it('a repaired stage still closes its issue, by producing or by having nothing left to do', async () => {
    const { store, commands, d } = setup();
    fail(commands);
    await runPass(d, FULL);
    await runPass(d, FULL);
    assert.equal(openTitles(store, 'review').length, 2);
    store.pulls = [];
    await runPass(d, FULL);
    assert.equal(openTitles(store, 'review').length, 2, 'one empty pass is not enough');
    await runPass(d, FULL);
    assert.equal(openTitles(store, 'review').length, 0, 'two are');
  });

  const notReady = (store: FakeStore, rt: string) => openTitles(store, 'review').filter((t) => t.includes(`admission on ${rt}`)).length;
  const noGrantOn = (c: FakeCommands, denied: (req: DispatchRequest) => boolean) => {
    const allowed = c.authorize.bind(c);
    c.authorize = (req) => (denied(req)
      ? { allowed: false, outcome: { kind: 'awaiting-approval', taskId: req.taskId, summary: NO_GRANT, nextAction: 'grant it' } } : allowed(req));
  };

  it('an item gone from the queue lets its issue close while another item waits on a grant nobody issues', async () => {
    const { store, commands, d } = setup();
    let granted = true;
    noGrantOn(commands, (req) => req.workClass === 'loop-review' && !granted);
    fail(commands);
    for (let i = 0; i < 2; i++) await runPass(d, FULL);
    assert.equal(notReady(store, 'pi-local'), 1);
    store.addIssue({ number: 21, labels: ['type:bug', 'effort:home'] });
    store.pulls = [];
    store.addPull({ number: 21, headRefOid: SHA('second') });
    granted = false;
    await runPass(d, FULL);
    assert.equal(notReady(store, 'pi-local'), 1, 'one such pass is not enough');
    await runPass(d, FULL);
    assert.deepEqual(openTitles(store, 'review'), [], '#20 is gone, and #21 never met the cause');
  });

  it('a cause replaced by another on its runtime closes while the other runtime is never granted', async () => {
    const { store, commands, d } = setup();
    noGrantOn(commands, (req) => req.workClass === 'loop-review' && req.runtime === 'claude-local');
    commands.refuse.add('pi-local');
    for (let i = 0; i < 2; i++) await runPass(d, FULL);
    assert.equal(notReady(store, 'pi-local'), 1);
    commands.refuse.clear();
    commands.admission.set('pi-local', { reason: 'Cannot read codex usage: the usage page did not load.', windows: [] });
    for (let i = 0; i < 2; i++) await runPass(d, FULL);
    const open = openTitles(store, 'review');
    assert.equal(open.length, 1, open.join('\n'));
    assert.match(open[0]!, /admission on pi-local: Cannot read codex usage/);
  });

  it('an item still waiting on the runtime its cause was seen on keeps the issue, though the cause was last seen on another', async () => {
    const { store, commands, d } = setup();
    store.addIssue({ number: 21, labels: ['type:bug', 'effort:home'] });
    store.addPull({ number: 21, headRefOid: SHA('second') });
    fail(commands);
    for (let i = 0; i < 2; i++) await runPass(d, FULL);
    noGrantOn(commands, (req) => req.taskId.startsWith('loop-review-pr21'));
    await runPass(d, FULL);
    store.pulls = store.pulls.filter((p) => p.number === 21);
    for (let i = 0; i < 3; i++) await runPass(d, FULL);
    assert.equal(notReady(store, 'pi-local'), 1);
  });

  it('a stage that waits throughout after one productive pass does not hold open an issue about an item that is gone', async () => {
    const { store, commands, d } = setup();
    fail(commands);
    for (let i = 0; i < 2; i++) await runPass(d, FULL);
    store.pulls = [];
    await runPass(d, FULL);
    store.addIssue({ number: 21, labels: ['type:bug', 'effort:home'] });
    store.addPull({ number: 21, headRefOid: SHA('second') });
    wait(commands);
    await runPass(d, FULL);
    assert.deepEqual(openTitles(store, 'review'), []);
  });

  it('a stage that produces again closes its issue, though the item it was seen on still waits', async () => {
    const { store, commands, d } = setup();
    fail(commands);
    for (let i = 0; i < 2; i++) await runPass(d, FULL);
    commands.refuse.clear();
    noGrantOn(commands, (req) => req.taskId.startsWith('loop-review-pr20'));
    commands.onDispatch = (input) => (input.workClass === 'loop-review' ? replied(input, reviewed(input)) : completed(input));
    store.addIssue({ number: 21, labels: ['type:bug', 'effort:home'] });
    store.addPull({ number: 21, headRefOid: SHA('second') });
    for (const head of ['second', 'third']) {
      store.pulls.find((p) => p.number === 21)!.headRefOid = SHA(head);
      const report = await runPass(d, FULL);
      assert.equal(report.stages.find((x) => x.stage === 'review')!.counts.produced, 1);
    }
    assert.deepEqual(openTitles(store, 'review'), []);
  });

  it('an issue recorded by an older build, which kept no items, still closes', async () => {
    const { store, commands, d } = setup();
    fail(commands);
    for (let i = 0; i < 2; i++) await runPass(d, FULL);
    const state = readState('example-org/larkspur');
    for (const f of Object.values(state.faults)) delete (f as { seenOn?: unknown }).seenOn;
    writeJson(join(loopDir('example-org/larkspur'), 'state.json'), state);
    wait(commands);
    for (let i = 0; i < 2; i++) await runPass(d, FULL);
    assert.deepEqual(openTitles(store, 'review'), []);
  });

  it('an improve stage taken out of the configuration does not leave its issue open', async () => {
    const { store, commands, d, at } = improveSetup();
    commands.refuse.add('claude-local');
    for (const h of [0, 25]) await runPass(at(h), FULL);
    assert.equal(openTitles(store, 'improve').length, 1);
    d.repo.storeConfig = fixtureStoreConfig();
    for (const h of [26, 27]) await runPass(at(h), FULL);
    assert.equal(openTitles(store, 'improve').length, 0);
  });

  it('the improve stage keeps its issue on the passes it is not due, and closes it when it runs clean', async () => {
    const { store, commands, d, at } = improveSetup();
    commands.refuse.add('claude-local');
    for (const h of [0, 25]) await runPass(at(h), FULL);
    assert.equal(openTitles(store, 'improve').length, 1);
    for (const h of [26, 27, 28]) await runPass(at(h), FULL);
    assert.equal(openTitles(store, 'improve').length, 1, 'three passes in which improve did not run');
    await runPass(at(50), FULL);
    assert.equal(everOpened(store, 'improve').length, 1);
    d.repo.storeConfig = improveConfig(1000); // the sample is no longer met, so the stage runs with an empty queue
    for (const h of [75, 100]) await runPass(at(h), FULL);
    assert.equal(openTitles(store, 'improve').length, 0);
  });

  it('the improve stage does nothing while the operator has it paused, stalls nothing, and runs once resumed', async () => {
    const { store, commands, at } = improveSetup();
    const ran = () => commands.dispatched.filter((d) => d.workClass === 'loop-improve').length;
    setPaused('example-org/larkspur', 'improve', true, 'octocat');
    for (const h of [0, 25, 50, 75]) {
      const report = await runPass(at(h), FULL);
      const improve = report.stages.find((s) => s.stage === 'improve')!;
      assert.equal(improve.notRun, true);
      assert.match(improve.notes.join(' '), /^stage paused by operator octocat since /);
    }
    assert.equal(ran(), 0);
    assert.equal(everOpened(store, 'improve').length, 0);
    assert.equal(readState('example-org/larkspur').lastImprove, undefined, 'a paused pass is not a run, so the stage is due as soon as it is resumed');
    setPaused('example-org/larkspur', 'improve', false, 'octocat');
    const resumed = await runPass(at(76), FULL);
    assert.notEqual(resumed.stages.find((s) => s.stage === 'improve')!.notRun, true);
    assert.equal(ran(), 1);
  });
});

function improveConfig(sample = 10): string {
  return fixtureStoreConfig()
    .replace('| status home | effort:home |', `| status home | effort:home |\n| improve minimum sample | ${sample} |\n| improve interval hours | 24 |\n| improve rank by | findings |`)
    .replace('| check | claude-local | model-check | low | 1 | 1 |', '| check | claude-local | model-check | low | 1 | 1 |\n| improve | claude-local | model-improve | low | 1 | 1 |');
}

/** A store with nothing to do but improve the review prompt, and passes at a given hour. */
function improveSetup() {
  for (let i = 0; i < 10; i++) {
    saveScorecard(card(`card_loop-review-pr${100 + i}-aa`, { stage: 'review', item: `PR #${100 + i}`, workType: 'bug', head: SHA(`h${i}`), findings: 0, independent: true }, {
      runtime: 'pi-local',
      settings: { requested: { model: 'model-other-1', effort: 'high' }, resolved: { model: 'model-other-1', effort: 'high' }, observed: { model: 'model-other-1', effort: 'high' }, prompt: { template: 'review', digest: promptDigest('review') } },
      reviews: [{ author: 'a', reviewer: { id: 'r', relationship: 'independent', independent: true }, source: 's', head: SHA(`h${i}`), at: 't', findingCount: 1 }],
    }));
  }
  const store = new FakeStore();
  store.addIssue({ number: 1, labels: ['effort', 'effort:home'] });
  const commands = new FakeCommands();
  const d = {
    store, commands, repo: new FakeRepo(improveConfig()), rules: fixtureRules(),
    improve: { targetGit: new GitRepo('/fixture/none'), command: 'x', pull: () => Promise.resolve({ title: 't', body: '' }) },
  };
  const at = (hour: number): PassDeps => ({ ...d, now: () => new Date(Date.parse('2026-12-01T00:00:00Z') + hour * 3_600_000) });
  return { store, commands, d, at };
}

describe('a missing grant stays in the status comment until a pass shows it exists', () => {
  it('keeps the improve stage\'s missing grant on passes it is not due, and drops it once granted', async () => {
    const { store, commands, d, at } = improveSetup();
    const allowed = commands.authorize.bind(commands);
    let granted = false;
    commands.authorize = (req) => (req.workClass === 'loop-improve' && !granted
      ? { allowed: false, outcome: { kind: 'awaiting-approval', taskId: req.taskId, summary: NO_GRANT, nextAction: 'grant it' } }
      : allowed(req));
    const line = () => /Stages with no grant \(stage on runtime\): (.*)/.exec((store.commentsBy.get(1) ?? []).map((c) => c.body).join('\n'))?.[1];
    await runPass(at(0), { dryRun: false });
    assert.equal(line(), 'improve on claude-local');
    const quiet = await runPass(at(1), { dryRun: false });
    assert.equal(quiet.stages.some((s) => s.stage === 'improve'), false, 'not due');
    assert.equal(line(), 'improve on claude-local', 'still missing, so still said');
    granted = true;
    await runPass(at(2), { dryRun: false });
    assert.equal(line(), 'none', 'and gone in the first pass after the grant, due or not');
    granted = false;
    await runPass(at(30), { dryRun: false });
    assert.equal(line(), 'improve on claude-local');
    d.repo.storeConfig = improveConfig().replace(/^\| improve (minimum sample|interval hours|rank by) .*\n/gm, '');
    await runPass(at(31), { dryRun: false });
    assert.equal(line(), 'none', 'a stage the configuration left out needs no grant');
  });
});

describe('one issue per cause, not per set of causes', () => {
  it('a second cause that comes and goes never closes or renames the first, and each issue lists every option\'s reason', async () => {
    const { store, commands, d } = setup();
    commands.refuse.add('pi-local');
    const past = { reason: FIVE_HOUR_REFUSAL, windows: [verdict('five-hour', { hoursToReset: 0 })] };
    const other = { reason: 'Cannot read claude-max usage: the usage page did not load.', windows: [] };
    for (const refusal of [past, past, other, past, other, other, past]) {
      commands.admission.set('claude-local', refusal);
      await runPass(d, { dryRun: false });
    }
    const pi = everOpened(store, 'review').filter((t) => t.includes('admission on pi-local'));
    assert.equal(pi.length, 1, everOpened(store, 'review').join('\n'));
    assert.ok(everOpened(store, 'review').every((t) => !(t.includes('pi-local') && t.includes('claude-local'))), 'no title joins two causes');
    const body = bodyOf(store, /admission on pi-local/);
    for (const reason of [/model-other-1·high on pi-local/, /model-other-2·high on pi-local/, /model-same·high on claude-local: .*five-hour/]) assert.match(body, reason);
  });

  it('each cause\'s issue lists every item it affects', async () => {
    const { store, commands, d } = setup();
    store.addIssue({ number: 21, labels: ['type:bug', 'effort:home'] });
    store.addPull({ number: 21, headRefOid: SHA('second') });
    BOTH.forEach((rt) => commands.refuse.add(rt));
    for (let i = 0; i < 2; i++) await runPass(d, { dryRun: false, stages: ['review'] });
    for (const rt of BOTH) assert.match(bodyOf(store, new RegExp(`admission on ${rt}`)), /PR #20: [\s\S]*PR #21: /);
  });
});

/* ---------------------------------------------- what a failed run is called */

type World = { store: FakeStore; commands: FakeCommands; deps: () => PassDeps };
/** Each stage that runs a model, with one item it would dispatch. */
const WORLDS: Record<string, () => World> = {
  review: () => { const { store, commands, d } = setup(); return { store, commands, deps: () => d }; },
  fix: () => {
    const { store, commands, d } = setup();
    const head = SHA('stall');
    store.addComment(20, `1. [high] wrong\n${renderReviewMarker({ sha: head, findings: 1, independent: true, reviewer: 'x', bodyDigest: EMPTY_BODY })}`);
    d.repo = new FakeRepo(fixtureStoreConfig({ typeRows: ['| `type:bug` | 4 |'] }), { 'origin/ticket/20': head });
    return { store, commands, deps: () => d };
  },
  sweep: () => {
    const store = new FakeStore();
    store.addIssue({ number: 1, labels: ['effort', 'effort:home'] });
    store.addIssue({ number: 50, labels: ['type:bug', 'auto', 'shaped', 'effort:home'] });
    const commands = new FakeCommands();
    const d = { store, commands, repo: new FakeRepo(fixtureStoreConfig({ typeRows: ['| `type:bug` | 4 |'] })), rules: fixtureRules() };
    return { store, commands, deps: () => d };
  },
  assess: () => {
    const store = new FakeStore();
    store.addIssue({ number: 1, labels: ['effort', 'effort:home'] });
    store.addIssue({ number: 60, labels: ['effort:home'] });
    const commands = new FakeCommands();
    const d = { store, commands, repo: new FakeRepo(), rules: fixtureRules() };
    return { store, commands, deps: () => d };
  },
  shape: () => {
    const store = new FakeStore();
    store.addIssue({ number: 1, labels: ['effort', 'effort:home'] });
    store.addIssue({ number: 8, body: 'unshaped' });
    const commands = new FakeCommands();
    const d = { store, commands, repo: new FakeRepo(), rules: fixtureRules() };
    return { store, commands, deps: () => d };
  },
  merge: () => {
    const { store, commands, d } = setup();
    d.repo = new FakeRepo(fixtureStoreConfig({ typeRows: ['| `type:bug` | 5 |'] }));
    store.addComment(20, renderReviewMarker({ sha: SHA('stall'), findings: 0, independent: true, reviewer: 'model-other-1', bodyDigest: EMPTY_BODY }));
    return { store, commands, deps: () => d };
  },
  improve: () => { const { store, commands, at } = improveSetup(); return { store, commands, deps: () => at(0) }; },
};
/** The title a stage's stall gets after two passes in which every dispatch ended this way. */
async function stallTitles(stage: string, end: (input: DispatchTaskInput, pass: number) => DispatchCommandResult, tweak: (w: World) => void = () => {}): Promise<{ titles: string[]; world: World }> {
  const world = WORLDS[stage]!();
  tweak(world);
  let pass = 0;
  world.commands.onDispatch = (input) => end(input, pass);
  for (; pass < 3; pass++) await runPass(world.deps(), { dryRun: false, stages: [stage as 'review'] });
  return { titles: everOpened(world.store, stage), world };
}
const ended = (input: DispatchTaskInput, kind: 'checks-failed' | 'remote-uncertain', summary: string): DispatchCommandResult => ({
  ...completed(input), outcome: { kind, taskId: input.taskId, summary, nextAction: 'look' },
});

for (const stage of Object.keys(WORLDS)) {
  describe(`the ${stage} stage names the failure that stalled it`, () => {
    it('a run stopped on its time limit and a refused one are two causes, each one issue however its numbers move', async () => {
      const slow = await stallTitles(stage, (i, pass) => ended(i, 'checks-failed', `The local Claude run did not finish within ${3600 + pass}s and was stopped.`));
      assert.equal(slow.titles.length, 1, slow.titles.join('\n'));
      assert.match(slow.titles[0]!, /did not finish within N and was stopped/);
      box.cleanup(); box = sandbox(); writeFloor(FIXTURE_FLOOR);
      const refused = await stallTitles(stage, (i) => ended(i, 'checks-failed', 'The local Claude run refused the request.'));
      assert.equal(refused.titles.length, 1, refused.titles.join('\n'));
      assert.match(refused.titles[0]!, /refused the request/);
    });

    it('a refusal met at dispatch time, on a window that resets ahead, is a wait like one met before it', async () => {
      const { titles, world } = await stallTitles(stage, (i) => ({
        outcome: { kind: 'quota-waiting', taskId: i.taskId, summary: WEEKLY_REFUSAL, nextAction: 'wait' }, recovered: [], runtimeDispatched: false,
        admission: { admitted: false, subscriptionId: 's', estimate: i.estimate!, windows: [verdict('weekly', { hoursToReset: 30 })] },
      }));
      assert.ok(world.commands.dispatched.length >= 3, 'each pass reached the dispatch');
      assert.deepEqual(titles, []);
      const last = readState('example-org/larkspur').lastPass!;
      assert.equal(last.classification, 'waiting', last.because);
      assert.match(last.because, /the weekly window on (claude|pi)-local resets at/);
    });

    if (stage !== 'merge') {
      it('a run that finished and left nothing says so', async () => {
        const { titles } = await stallTitles(stage, completed);
        assert.equal(titles.length, 1, titles.join('\n'));
        assert.match(titles[0]!, /without (output|opening a pull request)|pushed nothing/);
      });
    }
  });
}

describe('a stall title names the failure, never a local path or an instruction', () => {
  it('the fix stage\'s own findings about a run are each a cause', async () => {
    const reply = (text: string | undefined, over: Partial<Record<string, string>> = {}) => stallTitles('fix', (i) => {
      if (text) writeFileSync(outputFileIn(i.prompt)!, text);
      return completed(i);
    }, (w) => { Object.assign((w.deps().repo as FakeRepo).heads, over); });
    const seen = new Set<string>();
    for (const [text, expected] of [
      [undefined, /pushed nothing and left no reply/],
      ['I looked at it.', /pushed nothing and its reply does not judge the findings/],
    ] as const) {
      const { titles } = await reply(text);
      assert.equal(titles.length, 1, titles.join('\n'));
      assert.match(titles[0]!, expected);
      assert.doesNotMatch(titles[0]!, /Inspect/);
      seen.add(titles[0]!);
      box.cleanup(); box = sandbox(); writeFloor(FIXTURE_FLOOR);
    }
    assert.equal(seen.size, 2);
  });

  it('a session id, a process number and a model\'s own words do not open an issue a pass', async () => {
    const ids = ['0b08003e-5927-4262-9cad-90fd9db37813', 'ffeeddcc-aaaa-4bbb-8ccc-1234567890ab', 'c0ffee00-1111-4222-8333-444455556666'];
    const running = await stallTitles('shape', (i, pass) => ended(i, 'remote-uncertain', `Local Claude session ${ids[pass]} is still running as process ${41 + pass}.`));
    assert.equal(running.titles.length, 1, running.titles.join('\n'));
    assert.match(running.titles[0]!, /session N is still running as process N/);
    box.cleanup(); box = sandbox(); writeFloor(FIXTURE_FLOOR);
    const words = ['poem', 'song', 'rule'];
    const drafts = await stallTitles('improve', (i, pass) => replied(i, JSON.stringify({ kind: words[pass], rationale: 'because' })));
    assert.equal(drafts.titles.length, 1, drafts.titles.join('\n'));
    assert.match(drafts.titles[0]!, /the improve draft was refused: the draft's kind is not prompt or tier$/);
  });

  it('each way a finished review can be unusable is a cause of its own', async () => {
    const said: Array<[(i: DispatchTaskInput) => string, RegExp]> = [
      [() => 'Looks fine to me.', /finished without a REVIEW_RESULT line/],
      [(i) => `The description says REVIEW_RESULT:\nREVIEW_RESULT head=${i.loop!.head!} findings=0`, /quoted a REVIEW_RESULT line and gave none of its own/],
      [(i) => reviewed(i, '9'.repeat(40)), /names a different head/],
    ];
    for (const [text, expected] of said) {
      const { titles } = await stallTitles('review', (i) => replied(i, text(i)));
      assert.equal(titles.length, 1, titles.join('\n'));
      assert.match(titles[0]!, expected);
      box.cleanup(); box = sandbox(); writeFloor(FIXTURE_FLOOR);
    }
  });

  it('a git command that failed is named by what git said, with paths cut to their file name', async () => {
    const boom = 'Command failed: git -C /srv/octocat/src/larkspur worktree add --detach /srv/octocat/.state/worktrees/shape-8 abc1234\nPreparing worktree (detached HEAD)\nfatal: \'/srv/octocat/.state/worktrees/shape-8\' already exists\n';
    const { titles } = await stallTitles('shape', completed, (w) => { (w.deps().repo as FakeRepo).addWorktree = () => Promise.reject(new Error(boom)); });
    assert.equal(titles.length, 1, titles.join('\n'));
    assert.match(titles[0]!, /git worktree failed: fatal: 'N' already exists/);
    assert.doesNotMatch(titles[0]!, /octocat|\/srv|Command failed/);
  });

  it('a runtime binary that could not start keeps its file name and loses its folder', async () => {
    const { titles } = await stallTitles('shape', (i) => ({ ...ended(i, 'checks-failed', 'Could not start "/srv/octocat/.local/bin/claude": spawn /srv/octocat/.local/bin/claude ENOENT.'), runtimeDispatched: false }));
    assert.equal(titles.length, 1);
    assert.match(titles[0]!, /Could not start "claude": spawn claude ENOENT/);
    assert.doesNotMatch(titles[0]!, /\/srv/);
  });

  it('a failed GitHub read keeps the status that says what went wrong', () => {
    const [gone, down] = ['404: Not Found', '502: Bad Gateway'].map((s) => causeKey(`gh api repos/example-org/larkspur/pulls/20/reviews exited 1: HTTP ${s} (https://api.github.com/repos/example-org/larkspur/pulls/20)`));
    assert.match(gone!, /HTTP 404: Not Found/);
    assert.notEqual(gone, down);
    assert.equal(gone, causeKey('gh api repos/example-org/larkspur/pulls/21/reviews exited 1: HTTP 404: Not Found (https://api.github.com/repos/example-org/larkspur/pulls/21)'));
  });
});

describe('a review that ran and failed after other options could not start', () => {
  it('is named by the run, and its evidence keeps the earlier options\' reasons', async () => {
    const { titles, world } = await stallTitles('review', (i) => ended(i, 'checks-failed', 'The local Claude run refused the request.'), (w) => { w.commands.refuse.add('pi-local'); });
    assert.equal(titles.length, 1, titles.join('\n'));
    assert.match(titles[0]!, /claude-local.*refused the request/);
    assert.doesNotMatch(titles[0]!, /pi-local/);
    const body = bodyOf(world.store, /refused the request/);
    assert.match(body, /model-other-1·high on pi-local: admission refused on pi-local: pi-local over its threshold/);
    assert.match(body, /model-other-2·high on pi-local: admission refused on pi-local: pi-local over its threshold/);
    assert.match(body, /model-same·high on claude-local: .*refused the request/);
  });
});

describe('a stage that picked another option after one could not start', () => {
  it('is named by the run that failed, and its evidence keeps the option passed over', async () => {
    const { titles, world } = await stallTitles('shape', (i) => ended(i, 'checks-failed', 'The local Pi process ended without reporting `agent_settled`.'), (w) => {
      const repo = w.deps().repo as FakeRepo;
      repo.storeConfig = repo.storeConfig.replace(/^(\| shape \| claude-local \|.*)$/m, '$1\n| shape | pi-local | model-other-1 | high | 0 | 1 |');
      w.commands.refuse.add('claude-local');
    });
    assert.equal(titles.length, 1, titles.join('\n'));
    assert.match(titles[0]!, /the shape run on pi-local failed: The local Pi process ended/);
    assert.match(bodyOf(world.store, /shape run on pi-local/), /on claude-local: admission refused on claude-local: claude-local over its threshold/);
  });
});

describe('a runtime that cannot start beside another cause', () => {
  const FULL = { dryRun: false };
  const runtimeIssues = (store: FakeStore): string[] => store.issues.filter((i) => i.state.toUpperCase() === 'OPEN' && i.title.startsWith('[loop] runtime error')).map((i) => i.title).sort();
  const past = { reason: FIVE_HOUR_REFUSAL, windows: [verdict('five-hour', { hoursToReset: 0 })] };
  const ahead = { reason: FIVE_HOUR_REFUSAL, windows: [verdict('five-hour')] };

  it('stalls on the other cause alone, with the runtime in one issue of its own', async () => {
    const { store, commands, d } = setup();
    commands.unready.add('pi-local');
    commands.admission.set('claude-local', past);
    const first = await runPass(d, FULL);
    assert.match(first.because, /PR #20: waits on pi-local, not ready; its other options: admission: five-hour window full on claude-local/);
    for (let i = 0; i < 2; i++) await runPass(d, FULL);
    assert.deepEqual(runtimeIssues(store), ['[loop] runtime error: pi-local']);
    assert.equal(everOpened(store, 'review').length, 1, everOpened(store, 'review').join('\n'));
    assert.match(openTitles(store, 'review')[0]!, /five-hour window full on claude-local/);
    const body = bodyOf(store, /review stalled/);
    assert.match(body, /model-other-1·high on pi-local: pi-local not ready/, 'every option still says why');
    assert.match(body, /model-same·high on claude-local: admission refused/);
  });

  it('stalls nothing while the other option waits for a reset that will let the job in, or for a grant', async () => {
    const holds: [(c: FakeCommands) => unknown, RegExp][] = [
      [(c) => c.admission.set('claude-local', ahead), /its other options: the five-hour window on claude-local resets at/],
      [(c) => c.deniedRuntimes.add('claude-local'), /its other options: no grant for review on claude-local/],
    ];
    for (const [hold, says] of holds) {
      box.cleanup(); box = sandbox(); writeFloor(FIXTURE_FLOOR);
      const { store, commands, d } = setup();
      commands.unready.add('pi-local');
      hold(commands);
      for (let i = 0; i < 4; i++) assert.match((await runPass(d, FULL)).because, says);
      assert.deepEqual(runtimeIssues(store), ['[loop] runtime error: pi-local']);
      assert.deepEqual(everOpened(store, 'review'), []);
    }
  });

  it('does the same for a stage that picks one of its options, whichever of them is broken', async () => {
    for (const [broken, other] of [BOTH, [...BOTH].reverse()] as [string, string][]) {
      box.cleanup(); box = sandbox(); writeFloor(FIXTURE_FLOOR);
      const world = WORLDS['shape']!();
      const repo = world.deps().repo as FakeRepo;
      repo.storeConfig = repo.storeConfig.replace(/^(\| shape \| claude-local \|.*)$/m, '$1\n| shape | pi-local | model-other-1 | high | 0 | 1 |');
      world.commands.unready.add(broken);
      world.commands.refuse.add(other);
      for (let i = 0; i < 3; i++) await runPass(world.deps(), FULL);
      assert.deepEqual(runtimeIssues(world.store), [`[loop] runtime error: ${broken}`]);
      assert.deepEqual(everOpened(world.store, 'shape').map((t) => /admission on (\S+):/.exec(t)?.[1]), [other]);
    }
  });

  it('opens one issue for each of two runtimes that cannot start, and no stall', async () => {
    const { store, commands, d } = setup();
    BOTH.forEach((rt) => commands.unready.add(rt));
    for (let i = 0; i < 4; i++) await runPass(d, FULL);
    assert.deepEqual(runtimeIssues(store), ['[loop] runtime error: claude-local', '[loop] runtime error: pi-local']);
    assert.deepEqual(everOpened(store, 'review'), []);
  });

  it('leaves the stage\'s count where it was while only runtimes that cannot start hold it', async () => {
    const { store, commands, d } = setup();
    BOTH.forEach((rt) => commands.refuse.add(rt));
    await runPass(d, FULL);
    BOTH.forEach((rt) => commands.unready.add(rt));
    await runPass(d, FULL);
    assert.deepEqual(everOpened(store, 'review'), []);
    commands.unready.clear();
    await runPass(d, FULL);
    assert.equal(openTitles(store, 'review').length, 2, 'the second pass with the cause is the one that stalls');
  });

  it('closes a stall whose runtime then cannot start: that runtime\'s issue covers the item', async () => {
    const { store, commands, d } = setup();
    BOTH.forEach((rt) => commands.refuse.add(rt));
    for (let i = 0; i < 2; i++) await runPass(d, FULL);
    commands.unready.add('pi-local');
    for (let i = 0; i < 2; i++) await runPass(d, FULL);
    assert.deepEqual(openTitles(store, 'review').map((t) => /admission on (\S+):/.exec(t)?.[1]), ['claude-local']);
    assert.deepEqual(runtimeIssues(store), ['[loop] runtime error: pi-local']);
  });
});

describe('a pull request that waits for a person, or whose lost review is recovered, beside the stall rule', () => {
  const FULL = { dryRun: false };
  const noLine = (input: DispatchTaskInput) => (input.workClass === 'loop-review' ? replied(input, 'The review is posted on the pull request.') : completed(input));
  const reviewsRan = (c: FakeCommands): number => c.ran.filter((i) => i.workClass === 'loop-review').length;
  const reviewItem = (r: PassReport) => r.stages.find((s) => s.stage === 'review')!.items.find((i) => i.ref === 'PR #20')!;
  const streak = () => readState('example-org/larkspur').streaks.review ?? 0;
  /** Its ticket is past the earlier stages, so only the review can hold a pass. */
  const setupReview = () => { const t = setup(); t.store.issues[1]!.labels.push('auto', 'shaped'); return t; };
  /** One reviewer has used its only attempt on the head; the other has not run. */
  async function oneSpent() {
    const t = setupReview();
    t.commands.permittedAttempts = 1;
    t.commands.onDispatch = noLine;
    await runPass(t.d, FULL);
    assert.equal(reviewsRan(t.commands), 1);
    return t;
  }

  it('stalls nothing once every reviewer is used up, and the issue its runs opened closes', async () => {
    const { store, commands, d } = setupReview();
    commands.permittedAttempts = 1;
    commands.onDispatch = noLine;
    for (let i = 0; i < 2; i++) await runPass(d, FULL);
    assert.deepEqual(openTitles(store, 'review'), ['[loop] review stalled: review stage — the review run finished without a REVIEW_RESULT line']);
    for (let i = 0; i < 4; i++) {
      const r = await runPass(d, FULL);
      assert.equal(reviewItem(r).decision, 'skip');
      assert.equal(r.classification, 'waiting');
      assert.equal(streak(), 0);
    }
    assert.deepEqual(openTitles(store, 'review'), []);
    assert.equal(everOpened(store, 'review').length, 1);
    assert.ok(store.pulls[0]!.labels.includes('loop:needs-human'));
  });

  it('waits, and moves no streak, where one reviewer is used up and the other waits for a reset, a grant or its own run', async () => {
    const holds: Array<[(t: ReturnType<typeof setup>) => unknown, RegExp]> = [
      [({ commands }) => commands.admission.set('pi-local', { reason: FIVE_HOUR_REFUSAL, windows: [verdict('five-hour')] }), /PR #20 waiting: the five-hour window on pi-local resets at/],
      [({ commands }) => commands.deniedRuntimes.add('pi-local'), /PR #20 waiting: no grant for review on pi-local/],
      [({ commands }) => commands.running.add(`loop-review-pr20-${SHA('stall').slice(0, 8)}-t2`), /PR #20 waiting: the run of task loop-review-pr20-\S+-t2 on pi-local to end/],
    ];
    for (const [hold, says] of holds) {
      box.cleanup(); box = sandbox(); writeFloor(FIXTURE_FLOOR);
      const t = await oneSpent();
      const before = streak();
      hold(t);
      for (let i = 0; i < 4; i++) {
        const r = await runPass(t.d, FULL);
        assert.equal(reviewItem(r).decision, 'blocked');
        assert.equal(r.classification, 'waiting', r.because);
        assert.match(r.because, says);
      }
      assert.equal(streak(), before);
      assert.deepEqual(everOpened(t.store, 'review'), []);
      assert.equal(reviewsRan(t.commands), 1);
    }
  });

  it('stalls on the reviewer that could still run, never on the one that is used up', async () => {
    const { store, commands, d } = await oneSpent();
    commands.refuse.add('pi-local');
    for (let i = 0; i < 3; i++) await runPass(d, FULL);
    assert.deepEqual(everOpened(store, 'review').map((t) => t.split('— ')[1]), ['admission on pi-local: pi-local over its threshold']);
    assert.match(bodyOf(store, /review stalled/), /used 1 of 1 permitted attempts/, 'the evidence still says it');
  });

  it('opens the runtime\'s issue and no stall where the reviewer that is left cannot start', async () => {
    const { store, commands, d } = await oneSpent();
    commands.unready.add('pi-local');
    for (let i = 0; i < 4; i++) await runPass(d, FULL);
    assert.deepEqual(everOpened(store, 'review'), []);
    assert.equal(store.issues.filter((i) => i.title === '[loop] runtime error: pi-local').length, 1);
  });

  it('keeps one issue across a restart whose new run fails the same way', async () => {
    const { store, commands, d } = setupReview();
    d.repo = new FakeRepo(fixtureStoreConfig({ defaultRung: 3 }));
    store.issues.splice(1, 1); // an outside pull request has no ticket
    store.pulls[0]!.headRefName = 'feature';
    commands.onDispatch = noLine;
    const push = (n: number) => {
      store.pulls[0]!.headRefOid = SHA(`restart-${n}`);
      store.commitsBy.set(20, [{ oid: SHA(`restart-${n}`), message: 'feat: x', committedDate: '2020-01-01T00:00:00Z' }]);
    };
    for (let n = 1; n <= 3; n++) { push(n); await runPass(d, FULL); }
    assert.equal(openTitles(store, 'review').length, 1);
    push(4);
    assert.match(reviewItem(await runPass(d, FULL)).reason, /review limit reached/);
    store.pulls[0]!.labels.push(REVIEW_AGAIN_LABEL);
    for (let i = 0; i < 3; i++) await runPass(d, FULL);
    assert.equal(everOpened(store, 'review').length, 1, 'the same cause, so the same issue');
    assert.equal(openTitles(store, 'review').length, 1);
  });

  it('counts a recovered review as produced: the issue closes once and stays closed', async () => {
    const { store, commands, d } = setupReview();
    commands.onDispatch = noLine;
    for (let i = 0; i < 2; i++) await runPass(d, FULL);
    assert.equal(openTitles(store, 'review').length, 1);
    keep(commands, store);
    const r = await runPass(d, FULL);
    assert.equal(reviewItem(r).produced, true);
    assert.equal(streak(), 0);
    for (let i = 0; i < 3; i++) await runPass(d, FULL);
    assert.deepEqual(openTitles(store, 'review'), []);
    assert.equal(everOpened(store, 'review').length, 1);
  });

  it('names what stopped a recovery in the same words as a fresh review, so it opens one issue', async () => {
    const { store, commands, d } = setupReview();
    keep(commands, store);
    store.reviewThreads = () => Promise.reject(new Error(`gh api exited 1: HTTP 502: Bad Gateway (${commands.dispatched.length})`));
    for (let i = 0; i < 2; i++) assert.match(reviewItem(await runPass(d, FULL)).result!, /could not be verified/);
    commands.retained.clear();
    commands.onDispatch = (input) => replied(input, reviewed(input, undefined, 0));
    for (let i = 0; i < 2; i++) await runPass(d, FULL);
    assert.equal(everOpened(store, 'review').length, 1, everOpened(store, 'review').join('\n'));
    assert.match(everOpened(store, 'review')[0]!, /— active review threads could not be read: .*HTTP 502/);
  });

  it('names a pull request that changed under its review, or before a lost one was recorded', async () => {
    let world: World;
    const during = await stallTitles('review', (i, pass) => { world.store.pulls[0]!.body = `edited ${pass}`; return replied(i, reviewed(i)); }, (w) => { world = w; });
    assert.deepEqual(during.titles.map((t) => t.split('— ')[1]), ['the pull request changed while its review ran']);
    box.cleanup(); box = sandbox(); writeFloor(FIXTURE_FLOOR);
    const { store, commands, d } = setupReview();
    keep(commands, store);
    const live = store.pullsFromHead.bind(store);
    store.pullsFromHead = async (head) => (await live(head)).map((p) => ({ ...p, body: 'edited since it was planned' }));
    for (let i = 0; i < 2; i++) await runPass(d, { ...FULL, stages: ['review'] });
    assert.deepEqual(everOpened(store, 'review').map((t) => t.split('— ')[1]), ['the pull request changed before its retained review was recorded']);
  });

  it('waits when the last reviewer\'s quota goes between the plan and the dispatch, whatever the used-up one says', async () => {
    const { store, commands, d } = await oneSpent();
    let asked = 0;
    commands.admissionPreview = () => Promise.resolve(++asked % 2 === 1 ? { admitted: true } : { admitted: false, reason: FIVE_HOUR_REFUSAL, windows: [verdict('five-hour')] });
    for (let i = 0; i < 3; i++) {
      const r = await runPass(d, { ...FULL, stages: ['review'] });
      assert.equal(reviewItem(r).decision, 'dispatch');
      assert.equal(r.classification, 'waiting', r.because);
    }
    assert.deepEqual(everOpened(store, 'review'), []);
  });

  it('says nothing about a pull request it could not read: its issue and the streak stay', async () => {
    const { store, commands, d } = setupReview();
    BOTH.forEach((rt) => commands.refuse.add(rt));
    for (let i = 0; i < 2; i++) await runPass(d, FULL);
    const [titles, before] = [openTitles(store, 'review'), streak()];
    assert.equal(titles.length, 2);
    const read = store.comments.bind(store);
    store.comments = (n) => (n === 20 ? Promise.reject(new Error('HTTP 502')) : read(n));
    for (let i = 0; i < 3; i++) {
      const r = await runPass(d, FULL);
      assert.deepEqual(r.stages.find((s) => s.stage === 'review')!.unread, ['PR #20']);
    }
    assert.deepEqual(openTitles(store, 'review'), titles);
    assert.equal(streak(), before);
    store.comments = read;
    store.pulls = [];
    for (let i = 0; i < 2; i++) await runPass(d, FULL);
    assert.deepEqual(openTitles(store, 'review'), [], 'read again and gone, it closes');
  });

  it('a reply that is not an assessment is one cause, beside its own error issue', async () => {
    const { titles } = await stallTitles('assess', (i, pass) => replied(i, `I could not write the file, attempt ${'abc'[pass]}.`));
    assert.deepEqual(titles, ['[loop] assess stalled: assess stage — the assess run finished and its reply was not posted']);
  });

  /** A finished review of the pull request the loop never recorded, posted on GitHub. */
  function keep(commands: FakeCommands, store: FakeStore): void {
    commands.retained.set(20, [{
      runId: 'run_kept', taskId: 'loop-review-kept', head: SHA('stall'), bodyDigest: EMPTY_BODY, startedAt: '2026-01-01T10:00:00.000Z', endedAt: '2026-01-01T10:20:00.000Z',
      runtime: 'pi-local', model: 'model-other-1', effort: 'high', independent: true, reply: `Done.\nREVIEW_RESULT head=${SHA('stall')} findings=0`,
    }]);
    store.pullReviewsBy.set(20, [{ author: 'operator', commitId: SHA('stall'), submittedAt: '2026-01-01T10:19:00Z' }]);
  }
});
