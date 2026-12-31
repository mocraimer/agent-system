import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { DISPATCH_REQUEST_FILE, resolvePiStopped } from '../commands.js';
import type { DispatchTaskInput } from '../commands.js';
import { createGrant } from '../core/authority.js';
import { listReservations } from '../core/admission.js';
import { writeFloor } from '../core/floor.js';
import { processRecord, startTicks } from '../core/proc.js';
import { getRun, listRuns, saveRun } from '../core/run.js';
import type { RunRecord } from '../core/run.js';
import { OPERATOR, sandbox } from '../core/testkit.js';
import type { Sandbox } from '../core/testkit.js';
import type { RuntimeId } from '../core/authority.js';
import { coordinatorFacts } from '../console/service.js';
import { STATUS_BLOCKED, STATUS_NEEDS_HUMAN } from './labels.js';
import { loopTexts, newestReview, parsePrStatus } from './markers.js';
import { coordinatorCommands, runPass } from './pass.js';
import type { PassReport } from './supervisor.js';
import { commitAt, completed, FakeCommands, FakeRepo, FakeStore, FIXTURE_FLOOR, fixtureRules, fixtureStoreConfig, LOOP_ACCOUNT, replied, runToken, SHA, signedReviewMarker } from './testkit.js';
import type { LoopCommands } from './types.js';

// A run the loop was running when it was killed stays recorded as `running`, and its time limit died
// with the loop. These use the real run store, authority and recovery; only GitHub and the models are fakes.

const REPO = 'example-org/larkspur';
const HEAD = SHA('head-1');
const task = (order: number): string => `loop-review-pr20-${HEAD.slice(0, 8)}-t${order}`;
/** The process that dispatched a run: one that has exited, or this one. */
const gone = () => ({ host: hostname(), pid: spawnSync(process.execPath, ['-e', '']).pid });
const alive = () => processRecord();
/** A dispatcher of an earlier boot whose number another process, here this one, has now. */
const beforeReboot = () => ({ host: hostname(), pid: process.pid, boot: '22222222-2222-4222-8222-222222222222' });
const noBootId = !existsSync('/proc/sys/kernel/random/boot_id') && 'this host has no boot id';
/** The same after a WSL restart: the boot is still this one, and what has the number started later. */
const beforeWslRestart = () => ({ ...processRecord(), startTicks: (startTicks(process.pid) ?? 0) - 1 });
const noStartTicks = startTicks(process.pid) === undefined && 'this host does not say when a process started';
const RESTARTS = [['a reboot', beforeReboot, noBootId], ['a WSL restart', beforeWslRestart, noStartTicks]] as const;

/** The loop's own comments on the pull request. */
const own = (store: FakeStore) => loopTexts(store.commentsBy.get(20) ?? [], LOOP_ACCOUNT);

let box: Sandbox;
beforeEach(() => { box = sandbox(); writeFloor(FIXTURE_FLOOR); });
afterEach(() => box.cleanup());

/** A review pull request whose passes each run as a freshly started loop would. */
function setup(maxAttempts: number, author: 'claude' | 'gpt' = 'claude', stopLine = 3) {
  for (const runtime of ['pi-local', 'claude-local'] as const) {
    createGrant(OPERATOR, { repos: [REPO], workClasses: ['loop-review', 'loop-sweep'], triggerSources: [`agentsys-loop:${REPO}`],
      actions: ['review', 'author-changes', 'push-branch', 'open-pr'], runtimes: [runtime], profiles: ['default'],
      perTask: { maxAttempts, maxConcurrentRuns: 1, maxPaidCallUsd: 0 }, aggregate: { windowHours: 24, maxDispatchesPerWindow: 40, maxConcurrentRuns: 9 }, reason: 'fixture' });
  }
  const store = new FakeStore();
  store.addIssue({ number: 1, labels: ['effort', 'effort:home'] });
  store.addIssue({ number: 20, labels: ['type:bug', 'auto', 'shaped', 'effort:home'] });
  store.addPull({ number: 20, headRefOid: HEAD, headRefName: 'ticket/20' });
  if (author === 'gpt') store.commitsBy.set(20, [commitAt(HEAD, '2026-01-01T00:00:00Z', 'feat: x\n\nCo-Authored-By: GPT 6 <noreply@openai.com>')]);
  const fake = new FakeCommands((input) => replied(input, `Reviewed.\nREVIEW_RESULT head=${HEAD} findings=0 run=${runToken(input.prompt)}`));
  const over: Partial<LoopCommands> = {
    readiness: () => Promise.resolve(undefined), admissionPreview: (r, id, estimate) => fake.admissionPreview(r, id, estimate), dispatch: (i) => fake.dispatch(i),
  };
  const pass = (stages?: ['review'] | ['sweep']) => runPass({ store, commands: { ...coordinatorCommands(), ...over }, repo: new FakeRepo(fixtureStoreConfig({ typeRows: [`| \`type:bug\` | ${stopLine} |`] })), rules: fixtureRules() },
    { dryRun: false, ...(stages ? { stages } : {}) });
  const item = (r: PassReport) => r.stages.find((s) => s.stage === 'review')!.items.find((i) => i.ref === 'PR #20')!;
  const visible = (): string => own(store).filter((c) => parsePrStatus(c)).at(-1)?.body.split('<details>')[0]!.trim() ?? '';
  const label = () => store.pulls[0]!.labels.filter((l) => l.startsWith('loop:'));
  const opened = () => store.issues.filter((i) => i.title.startsWith('[loop]')).map((i) => i.title);
  return { store, fake, pass, item, visible, label, opened };
}

/** A review run of one tier at the head, dispatched and never recorded as ended unless `over` says so. */
function put(id: string, order: number, over: Partial<RunRecord> = {}, runtime: RuntimeId = 'pi-local', maxAttempts = 2): void {
  const evidenceDir = join(box.root, 'evidence', id);
  mkdirSync(evidenceDir, { recursive: true });
  writeFileSync(join(evidenceDir, DISPATCH_REQUEST_FILE), JSON.stringify({ prompt: 'review it' }));
  const base = completed({ taskId: task(order), runtime, actions: ['review'], settings: { model: 'm', effort: 'high' } } as unknown as DispatchTaskInput).run!;
  saveRun({ ...base, id, repo: REPO, workClass: 'loop-review', evidenceDir, runtimeDispatched: true, status: 'running', startedAt: new Date(Date.now() - 60_000).toISOString(),
    sessionId: `session-${id}`, admissionId: `res_${id}`, limits: { maxAttempts, maxConcurrentRuns: 1, maxPaidCallUsd: 0 },
    loop: { stage: 'review', item: 'PR #20', workType: 'type:bug', stopLine: 3, head: HEAD, bodyDigest: createHash('sha256').update('').digest('hex'), independent: true }, ...over });
  mkdirSync(join(box.root, 'reservations'), { recursive: true });
  writeFileSync(join(box.root, 'reservations', `res_${id}.json`), JSON.stringify({ id: `res_${id}`, subscriptionId: runtime, taskId: over.taskId ?? task(order), runId: id,
    estimate: { fiveHourPercent: 0, weeklyPercent: 1, uncertaintyPercent: 1, basis: 'operator-bound', detail: 'fixture' }, createdAt: new Date().toISOString(), state: over.status && over.status !== 'running' ? 'released' : 'held' }));
}
const ended = (): Partial<RunRecord> => ({ status: 'completed', endedAt: new Date(Date.now() - 30_000).toISOString() });
const resolvePi = (runId: string) => resolvePiStopped(OPERATOR, { runId, confirmStopped: true, evidence: 'inspected the process group', reason: 'the loop was killed' });

describe('a review the loop was killed during waits for a person, not for itself', () => {
  /** The first reviewer was running when the loop was killed; the second has used its attempts. */
  function killed(maxAttempts: number) {
    const t = setup(maxAttempts);
    put('run_killed', 1, { dispatchOwner: gone() }, 'pi-local', maxAttempts);
    for (let n = 0; n < maxAttempts; n++) put(`run_spent${n}`, 2, ended(), 'pi-local', maxAttempts);
    return t;
  }

  it('asks for a person from the first pass on, naming the command, with no silent wait', async (c) => {
    const t = killed(2);
    for (let n = 1; n <= 5; n++) {
      const r = await t.pass();
      assert.equal(t.item(r).decision, 'skip', `pass ${n}`);
      assert.deepEqual(t.label(), [STATUS_NEEDS_HUMAN]);
      assert.match(t.visible(), new RegExp(`agentsys status --task ${task(1)}.*agentsys resolve-pi`));
      assert.doesNotMatch(t.visible(), /Nothing is needed from you|still going/);
      assert.doesNotMatch(r.because, /to end\b/);
    }
    assert.equal(getRun('run_killed')!.status, 'running', 'nothing claims the run stopped');
    assert.equal(t.fake.dispatched.length, 0);
    assert.equal(own(t.store).filter((m) => parsePrStatus(m)).length, 1);
    c.diagnostic(`killed loop\n${t.visible()}`);
  });

  it('reviews again on the pass after the operator settles the run', async () => {
    const t = killed(2);
    await t.pass();
    resolvePi('run_killed');
    await t.pass();
    assert.deepEqual(t.fake.dispatched.map((i) => i.taskId), [task(1)]);
    assert.equal(newestReview(own(t.store))?.findings, 0);
  });

  it('names the command on the last attempt too, and only the used attempts once it is settled', async (c) => {
    const t = killed(1);
    await t.pass();
    assert.deepEqual(t.label(), [STATUS_NEEDS_HUMAN]);
    assert.match(t.visible(), new RegExp(`used 1 of 1 permitted attempts.*agentsys status --task ${task(1)}.*agentsys resolve-pi`));
    assert.doesNotMatch(t.visible(), /the loop goes on/, 'settling the run brings no attempt back');
    c.diagnostic(`killed on its last attempt\n${t.visible()}`);
    resolvePi('run_killed');
    await t.pass();
    assert.deepEqual(t.label(), [STATUS_NEEDS_HUMAN]);
    assert.match(t.visible(), /used 1 of 1 permitted attempts/);
    assert.doesNotMatch(t.visible(), /resolve-pi/);
    assert.equal(t.fake.dispatched.length, 0);
  });

  it('says whose the run is while the other reviewer waits for a reset, and never holds that window as if it would end', async () => {
    const t = setup(2);
    put('run_killed', 1, { dispatchOwner: gone() });
    t.fake.admission.set('pi-local', { reason: 'full', windows: [{ kind: 'weekly', thresholdPercent: 60, usedPercent: 100, reservedPercent: 0, marginPercent: 5, estimatePercent: 4, availablePercent: -45, fits: false, resetsAt: 'Nov 11, 11:30pm', hoursToReset: 3 }] });
    await t.pass();
    assert.deepEqual(t.label(), [STATUS_BLOCKED], 'the other reviewer comes back by itself');
    assert.match(t.visible(), /agentsys resolve-pi/);
    assert.match(t.visible(), /yours to settle/);
    assert.doesNotMatch(t.visible(), /Nothing is needed from you/);
    assert.equal(listReservations().find((r) => r.runId === 'run_killed')?.state, 'outstanding');
  });

  it('says it beside a same-family review as well', async () => {
    const t = setup(2);
    put('run_killed', 1, { dispatchOwner: gone() });
    t.store.addComment(20, signedReviewMarker({ sha: HEAD, findings: 0, independent: false, reviewer: 'model-same·high', bodyDigest: createHash('sha256').update('').digest('hex') }));
    t.fake.refuse.add('pi-local');
    await t.pass();
    assert.deepEqual(t.label(), [STATUS_BLOCKED]);
    assert.match(t.visible(), /agentsys resolve-pi.*yours to settle/s);
    assert.doesNotMatch(t.visible(), /Nothing is needed from you/);
  });

  it('waits quietly for a run whose dispatcher is alive, on its last attempt too', async () => {
    for (const maxAttempts of [2, 1]) {
      box.cleanup(); box = sandbox(); writeFloor(FIXTURE_FLOOR);
      const t = setup(maxAttempts);
      put('run_live', 1, { dispatchOwner: alive() }, 'pi-local', maxAttempts);
      for (let n = 0; n < maxAttempts; n++) put(`run_spent${n}`, 2, ended(), 'pi-local', maxAttempts);
      for (let n = 0; n < 4; n++) {
        const r = await t.pass();
        assert.equal(t.item(r).decision, 'blocked');
        if (n === 0) continue; // the first pass also posts the assessment
        assert.equal(r.classification, 'waiting');
        assert.match(r.because, new RegExp(`the run of task ${task(1)} on pi-local to end`));
      }
      assert.deepEqual(t.label(), [STATUS_BLOCKED]);
      assert.match(t.visible(), /Nothing is needed from you/);
      assert.deepEqual(t.opened(), []);
      assert.equal(listReservations().find((r) => r.runId === 'run_live')?.state, 'held');
    }
  });

  for (const [restart, left, skip] of RESTARTS) {
    it(`asks for a person after ${restart} too, when another process has the dispatcher's number`, { skip }, async () => {
      const t = setup(2);
      put('run_killed', 1, { dispatchOwner: left() });
      for (const n of [0, 1]) put(`run_spent${n}`, 2, ended());
      for (let n = 1; n <= 5; n++) {
        const r = await t.pass();
        assert.equal(t.item(r).decision, 'skip', `pass ${n}`);
        assert.deepEqual(t.label(), [STATUS_NEEDS_HUMAN]);
        assert.match(t.visible(), new RegExp(`agentsys status --task ${task(1)}.*agentsys resolve-pi`));
        assert.doesNotMatch(t.visible(), /Nothing is needed from you|still going/);
      }
      assert.equal(t.fake.dispatched.length, 0);
      assert.equal(listReservations().find((r) => r.runId === 'run_killed')?.state, 'outstanding');
      assert.deepEqual(coordinatorFacts(REPO).runsInFlight.map((r) => [r.runId, r.lost]), [['run_killed', true]]);
    });

    it(`settles a local Claude run left from before ${restart}, with no person`, { skip }, async () => {
      const t = setup(2, 'gpt');
      put('run_claude', 1, { dispatchOwner: left() }, 'claude-local');
      // The session's own number belongs to an unrelated live process now as well.
      mkdirSync(join(box.root, 'claude-local'), { recursive: true });
      writeFileSync(join(box.root, 'claude-local', 'session-run_claude.json'), JSON.stringify(left()));
      await t.pass();
      assert.notEqual(getRun('run_claude')!.status, 'running');
      assert.equal(getRun('run_claude')!.dispatchOwner, undefined);
      assert.equal(listReservations().find((r) => r.id === 'res_run_claude')!.state, 'released');
      assert.doesNotMatch(t.label().join(), new RegExp(STATUS_NEEDS_HUMAN));
      assert.deepEqual(t.fake.dispatched.map((i) => i.taskId), [task(1)]);
      assert.equal(newestReview(own(t.store))?.findings, 0);
    });
  }

  it('leaves a run an older build claimed as it was: its number in use still counts as its dispatcher', async () => {
    const t = setup(2);
    put('run_old', 1, { dispatchOwner: { host: hostname(), pid: process.pid } });
    for (const n of [0, 1]) put(`run_spent${n}`, 2, ended());
    const before = getRun('run_old');
    assert.equal(t.item(await t.pass()).decision, 'blocked');
    assert.deepEqual(t.label(), [STATUS_BLOCKED]);
    assert.deepEqual(getRun('run_old'), before);
    assert.equal(listReservations().find((r) => r.runId === 'run_old')?.state, 'held');
  });

  it('settles a local Claude run whose process ended without a person, and asks for one while that process lives', async () => {
    const t = setup(2, 'gpt');
    put('run_claude', 1, { dispatchOwner: gone() }, 'claude-local');
    mkdirSync(join(box.root, 'claude-local'), { recursive: true });
    const session = join(box.root, 'claude-local', 'session-run_claude.json');
    writeFileSync(session, JSON.stringify({ pid: process.pid }));
    for (let n = 0; n < 2; n++) {
      await t.pass();
      assert.deepEqual(t.label(), [STATUS_NEEDS_HUMAN]);
      assert.match(t.visible(), /agentsys recover/);
      assert.doesNotMatch(t.visible(), /resolve-pi/);
    }
    writeFileSync(session, JSON.stringify({ pid: gone().pid }));
    await t.pass();
    assert.notEqual(getRun('run_claude')!.status, 'running');
    assert.deepEqual(t.fake.dispatched.map((i) => i.taskId), [task(1)]);
    assert.equal(newestReview(own(t.store))?.findings, 0);
  });
});

it('a sweep the loop was killed during is left for a person by name, and the next ticket still runs', async () => {
  const t = setup(2);
  t.store.pulls = [];
  t.store.issues = t.store.issues.filter((i) => i.number !== 20);
  for (const number of [50, 51]) t.store.addIssue({ number, labels: ['type:bug', 'auto', 'shaped', 'effort:home'] });
  t.store.addComment(50, '<!-- fixture-claim -->\nClaimed by: fixture-loop');
  const sweep = (over: Partial<RunRecord>) => put('run_sweep', 1, { taskId: 'loop-sweep-50', workClass: 'loop-sweep', loop: { stage: 'sweep', item: '#50', workType: 'type:bug', stopLine: 3 }, ...over });
  const reason = async () => (await t.pass(['sweep'])).stages[0]!.items.find((i) => i.ref === '#50')!.reason;
  sweep({ dispatchOwner: alive() });
  assert.equal(await reason(), 'claim outstanding; its run is in flight');
  sweep({ dispatchOwner: gone() });
  assert.match(await reason(), /^claim outstanding; .*nobody has confirmed stopped .*agentsys status --task loop-sweep-50.*agentsys resolve-pi/);
  assert.ok(t.fake.dispatched.every((i) => i.taskId === 'loop-sweep-51'));
  assert.ok(t.fake.dispatched.length > 0);
  assert.equal(listRuns().find((r) => r.id === 'run_sweep')?.status, 'running');
  t.store.commentsBy.set(50, []);
  assert.match(await reason(), /nobody has confirmed stopped .*agentsys status --task loop-sweep-50/, 'with its claim deleted too');
  assert.match(t.store.commentsBy.get(1)!.map((c) => c.body).join('\n'), /Runs nobody has confirmed stopped: #50\n {2}- #50: .*agentsys resolve-pi/);
});

describe('a fix the loop was killed during, on a ticket whose grant stands', () => {
  const taskId = `loop-fix-pr20-${HEAD.slice(0, 8)}`;
  function killed(instruction: boolean) {
    const t = setup(2, 'claude', 4);
    t.store.addComment(20, signedReviewMarker({ sha: HEAD, findings: 2, independent: true, reviewer: 'x', bodyDigest: createHash('sha256').update('').digest('hex') }));
    if (instruction) {
      t.store.addComment(20, 'Please rename it.', 'maintainer');
      t.store.pulls[0]!.labels.push('apply-comment');
      t.store.setLabelActor(20, 'apply-comment', 'maintainer');
    }
    put('run_fix', 1, { taskId, workClass: 'loop-fix', loop: { stage: 'fix', item: 'PR #20', workType: 'type:bug', stopLine: 4, head: HEAD, round: 1 }, dispatchOwner: gone() });
    return t;
  }

  it('asks for a person on the pull request from the first pass on, for a person\'s instruction too, and goes on once it is settled', async (c) => {
    for (const instruction of [false, true]) {
      box.cleanup(); box = sandbox(); writeFloor(FIXTURE_FLOOR);
      const t = killed(instruction);
      for (let n = 1; n <= 5; n++) {
        const report = await t.pass();
        assert.equal(report.stages.find((s) => s.stage === 'fix')!.items[0]!.decision, 'skip', `pass ${n}`);
        assert.deepEqual(t.label(), [STATUS_NEEDS_HUMAN]);
        assert.match(t.visible(), new RegExp(`agentsys status --task ${taskId}.*agentsys resolve-pi.*settles it`, 's'));
        assert.match(t.visible(), /Needs you/);
      }
      assert.equal(t.fake.dispatched.length, 0);
      assert.equal(t.store.pulls[0]!.labels.includes('apply-comment'), instruction, 'the instruction still waits');
      c.diagnostic(t.visible());
      createGrant(OPERATOR, { repos: [REPO], workClasses: ['loop-fix'], triggerSources: [`agentsys-loop:${REPO}`], actions: ['author-changes', 'push-branch'], runtimes: ['pi-local', 'claude-local'], profiles: ['default'],
        perTask: { maxAttempts: 2, maxConcurrentRuns: 1, maxPaidCallUsd: 0 }, aggregate: { windowHours: 24, maxDispatchesPerWindow: 40, maxConcurrentRuns: 9 }, reason: 'fixture' });
      resolvePi('run_fix');
      const after = await t.pass();
      assert.equal(after.stages.find((s) => s.stage === 'fix')!.items[0]!.decision, 'dispatch');
      assert.doesNotMatch(t.visible(), /agentsys/);
    }
  });

  it('asks the same way for a check before a merge', async () => {
    const t = setup(2, 'claude', 5);
    t.store.addComment(20, signedReviewMarker({ sha: HEAD, findings: 0, independent: true, reviewer: 'x', bodyDigest: createHash('sha256').update('').digest('hex') }));
    put('run_merge', 1, { taskId: `loop-merge-pr20-${HEAD.slice(0, 8)}`, workClass: 'loop-merge', loop: { stage: 'merge', item: 'PR #20', workType: 'type:bug', stopLine: 5, head: HEAD }, dispatchOwner: gone() });
    await t.pass();
    assert.deepEqual(t.label(), [STATUS_NEEDS_HUMAN]);
    assert.match(t.visible(), /merge stage cannot start.*agentsys status --task loop-merge-pr20-.*agentsys resolve-pi/s);
  });
});

describe('a run left by a killed loop, on a ticket whose text changed after its grant', () => {
  const edited = { createdAt: '2026-09-10T01:00:00Z', openedBy: 'outsider', openedByCollaborator: false, renames: [],
    events: [{ type: 'labeled' as const, label: 'auto', actor: 'maintainer', at: '2026-09-10T12:00:00Z' }], edits: [{ editor: 'outsider', at: '2026-09-10T13:00:00Z' }] };
  const again = { ...edited, events: [...edited.events, { type: 'labeled' as const, label: 'auto', actor: 'maintainer', at: '2026-09-10T14:00:00Z' }] };

  it('names both for a sweep, in the pass report and the loop\'s status comment, and starts nothing until both are answered', async () => {
    const t = setup(2);
    t.store.pulls = [];
    t.store.addComment(20, '<!-- fixture-claim -->\nClaimed by: fixture-loop');
    t.store.histories.set(20, edited);
    put('run_sweep', 1, { taskId: 'loop-sweep-20', workClass: 'loop-sweep', loop: { stage: 'sweep', item: '#20', workType: 'type:bug', stopLine: 3 }, dispatchOwner: gone() });
    const reason = async () => { const i = (await t.pass(['sweep'])).stages[0]!.items.find((x) => x.ref === '#20')!; return i.decision === 'skip' ? i.reason : i.decision; };
    const status = () => (t.store.commentsBy.get(1) ?? []).at(-1)!.body;
    const run = /agentsys status --task loop-sweep-20.*agentsys resolve-pi/;
    const grant = /the body was changed by outsider at 2026-09-10T13.*remove `auto` and apply it again/;
    for (const said of [await reason(), status()]) { assert.match(said, run); assert.match(said, grant); }

    t.store.histories.set(20, again);
    assert.match(await reason(), run);
    assert.doesNotMatch(await reason(), grant);

    t.store.histories.set(20, edited);
    resolvePi('run_sweep');
    assert.match(await reason(), grant);
    assert.doesNotMatch(await reason(), run);
    assert.equal(t.fake.dispatched.length, 0);
    t.store.histories.set(20, again);
    await t.pass(['sweep']);
    assert.deepEqual(t.fake.dispatched.map((i) => i.taskId), ['loop-sweep-20']);
  });

  it('tells the pull request what to do about the grant, and about the fix run too while that is unsettled', async (c) => {
    const t = setup(2, 'claude', 4);
    t.store.histories.set(20, edited);
    t.store.addComment(20, signedReviewMarker({ sha: HEAD, findings: 2, independent: true, reviewer: 'x', bodyDigest: createHash('sha256').update('').digest('hex') }));
    await t.pass();
    const grant = /ticket #20.*the body was changed by outsider at 2026-09-10T13:00:00Z, after maintainer applied `auto`.*remove `auto` and apply it again/s;
    assert.deepEqual(t.label(), [STATUS_NEEDS_HUMAN]);
    assert.match(t.visible(), grant);
    assert.doesNotMatch(t.visible(), /agentsys/);

    const taskId = `loop-fix-pr20-${HEAD.slice(0, 8)}`;
    put('run_fix', 1, { taskId, workClass: 'loop-fix', loop: { stage: 'fix', item: 'PR #20', workType: 'type:bug', stopLine: 4, head: HEAD, round: 1 }, dispatchOwner: gone() });
    await t.pass();
    assert.deepEqual(t.label(), [STATUS_NEEDS_HUMAN]);
    assert.match(t.visible(), grant);
    assert.match(t.visible(), new RegExp(`agentsys status --task ${taskId}.*agentsys resolve-pi`, 's'));
    assert.match(t.visible(), /The run named above is yours to settle as well/);
    c.diagnostic(`withheld fix beside a killed one\n${t.visible()}`);

    resolvePi('run_fix');
    await t.pass();
    assert.match(t.visible(), grant);
    assert.doesNotMatch(t.visible(), /agentsys/, 'settling the run rewrites the comment');
    t.store.histories.set(20, { ...edited, edits: [{ editor: 'someone-else', at: '2026-09-10T15:00:00Z' }] });
    await t.pass();
    assert.match(t.visible(), /changed by someone-else at 2026-09-10T15/, 'and so does another change');
    assert.equal(t.fake.dispatched.length, 0);
  });
});
