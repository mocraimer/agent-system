import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Reservation, SubscriptionPolicy } from '../core/admission.js';
import type { RunRecord } from '../core/run.js';
import type { UsageReading, UsageWindow } from '../core/usage.js';
import { renderFaultMarker, SHAPE_QUESTIONS_MARKER } from '../loop/markers.js';
import { NEEDS_HUMAN_LABEL, STATUS_NEEDS_HUMAN } from '../loop/labels.js';
import { parseStoreConfig } from '../loop/policy.js';
import type { StageReport } from '../loop/supervisor.js';
import { fixtureStoreConfig, SHA, signedFixMarker } from '../loop/testkit.js';
import { buildBoard } from './facts.js';
import type { ProjectPicture, StationPicture } from './live.js';
import type { ProjectInput, RunFact } from './picture.js';
import { historyPicture, improvePicture, pastRuns, projectPicture, runDetail, usualTimes, windowPictures } from './picture.js';
import type { StoreSnapshot } from './snapshot.js';
import { card, claim, comment, coordinator, issue, pass, proposal, pull, review, RULES, snapshot } from './testkit.js';

const POLICY = parseStoreConfig(fixtureStoreConfig({ defaultRung: 5, typeRows: ['| `type:bug` | 3 |', '| `type:chore` | 5 |'] }));
const NOW = new Date('2026-09-18T12:00:00Z');
const minutesAgo = (n: number): string => new Date(NOW.getTime() - n * 60_000).toISOString();

let nextRun = 0;
function run(stage: string, item: string, over: Partial<RunRecord> = {}): RunRecord {
  const id = `run_${String(nextRun++).padStart(4, '0')}`;
  return {
    id, taskId: `loop-${stage}-${id}`, attempt: 1, authority: { type: 'grant', id: 'grant_fixture', version: 1 },
    limits: { maxAttempts: 3, maxConcurrentRuns: 1, maxPaidCallUsd: 1 }, runtime: 'pi-local', profile: 'default', actions: ['review'],
    settings: { requested: { model: 'm', effort: 'high' }, resolved: { model: 'm', effort: 'high' }, observed: { model: 'unknown', effort: 'unknown' } },
    startedAt: minutesAgo(5), status: 'running', repo: 'example-org/larkspur', runtimeDispatched: true,
    loop: { stage, item, workType: 'bug' }, dispatchOwner: { host: 'h', pid: 41 }, ...over,
  };
}

/** A run whose provider took `minutes`, its record written long after. */
function ended(stage: string, minutes: number, over: Partial<RunRecord> = {}): RunRecord {
  return run(stage, '#9', {
    status: 'completed', startedAt: minutesAgo(600), endedAt: minutesAgo(1),
    timing: { dispatchStartedAt: minutesAgo(600), providerEndedAt: minutesAgo(600 - minutes) }, ...over,
  });
}

const fact = (r: RunRecord, over: Partial<RunFact> = {}): RunFact => ({ run: r, lost: false, ...over });

/** The picture of a store, its board built with the same runs in flight. */
function picture(snap: StoreSnapshot, over: Partial<ProjectInput> = {}): ProjectPicture {
  const runs = over.runs ?? [];
  const board = buildBoard({
    read: { snapshot: snap }, rules: RULES, policy: POLICY,
    coordinator: coordinator({ runsInFlight: runs.filter((f) => f.run.status === 'running').map((f) => ({
      runId: f.run.id, taskId: f.run.taskId, runtime: f.run.runtime, startedAt: f.run.startedAt, ...(f.lost ? { lost: true as const } : {}),
    })) }),
  });
  return projectPicture({
    id: 'larkspur', name: 'larkspur', repo: 'example-org/larkspur', store: { state: 'fresh', refreshing: false }, records: 'ready',
    board, policy: POLICY, usual: new Map(), paused: {}, loop: {}, passes: [], now: NOW, ...over, runs,
  });
}

const at = (p: ProjectPicture, stage: string): StationPicture => p.stations.find((s) => s.stage === stage)!;

const labeled = (label: string, atTime: string) => ({ type: 'labeled' as const, label, actor: 'octocat', at: atTime });
const head = (n: number): string => SHA(`head-${n}`);

/** One of everything that can wait for a person, and some things that do not. */
function everything(): StoreSnapshot {
  return snapshot({
    issues: [
      issue(1, { comments: [proposal('body of 1', '2026-09-11T00:00:00Z')] }),
      issue(2, { labels: ['shaped', 'effort:x'], events: [labeled('shaped', '2026-09-12T00:00:00Z')] }),
      issue(3, { labels: ['escalated'] }),
      issue(4, { assignees: ['someone-else'] }),
      issue(5, { labels: [NEEDS_HUMAN_LABEL], comments: [comment(`${SHAPE_QUESTIONS_MARKER}\nwhich one?`, '2026-09-09T00:00:00Z')] }),
      issue(6, { comments: [claim()] }),
      issue(7, { body: `${renderFaultMarker('ab'.repeat(16))}\nbroken`, author: 'octocat', createdAt: '2026-09-17T00:00:00Z' }),
      issue(8, { labels: ['HUMAN'] }),
      issue(9),
      issue(10, { labels: ['question'] }),
      issue(11, { labels: ['shaped', 'auto'] }),
    ],
    pulls: [
      pull(101, { checks: 'failure' }),
      pull(102, { headRefOid: head(102), comments: [review(head(102), 2), comment(signedFixMarker({ round: 1, from: head(102), to: head(102) }))] }),
      pull(103, { headRefName: 'outside', labels: [STATUS_NEEDS_HUMAN] }),
      pull(104, { headRefName: 'outside-2', headRefOid: head(104), comments: [review(head(104), 0)] }),
      pull(105, { headRefOid: head(105), comments: [review(head(105), 0)] }),
      pull(106, { headRefName: 'ticket/66', labels: ['HUMAN'] }),
      pull(107),
    ],
    referencedPulls: [pull(60, { headRefName: 'ticket/6', state: 'MERGED', mergedAt: '2026-09-08T00:00:00Z' })],
  });
}

describe('every item that waits for a person has a station and an ask', () => {
  it('places each from a structured fact', () => {
    const p = picture(everything());
    const pile = (stage: string) => at(p, stage).pile;
    assert.deepEqual(pile('shape'), { count: 2, oldestAt: '2026-09-09T00:00:00Z', refs: ['#5', '#1'] });
    assert.deepEqual(pile('assess'), { count: 1, ask: 'let-build', oldestAt: '2026-09-12T00:00:00Z', refs: ['#2'], title: 'ticket 2' });
    assert.deepEqual(pile('sweep')!.refs, ['#3', '#4']);
    assert.deepEqual(pile('fix'), { count: 2, ask: 'look', oldestAt: '2026-09-10T10:00:00Z', refs: ['PR #102', 'PR #101'] });
    assert.deepEqual(pile('review'), { count: 1, ask: 'look', refs: ['PR #103'], title: 'pr 103' });
    // A pull request the loop did not open is a person's to merge; one it opened is queued for the merge stage.
    assert.deepEqual(pile('merge'), { count: 1, ask: 'merge', oldestAt: '2026-09-10T10:00:00Z', refs: ['PR #104'], title: 'pr 104' });
    assert.deepEqual(at(p, 'merge').queued, ['PR #105']);
    assert.deepEqual(pile('close'), { count: 1, ask: 'close', oldestAt: '2026-09-08T00:00:00Z', refs: ['#6'], title: 'ticket 6' });
    assert.deepEqual(p.faults, { count: 1, ask: 'read-fault', oldestAt: '2026-09-17T00:00:00Z', refs: ['#7'], title: 'ticket 7' });
    assert.deepEqual(at(p, 'shape').held!.refs, ['#8']);
    assert.deepEqual(at(p, 'review').held!.refs, ['PR #106']);
    assert.deepEqual(at(p, 'shape').queued, ['#9']);
    assert.deepEqual(at(p, 'sweep').queued, ['#11']);
    assert.deepEqual(at(p, 'review').queued, ['PR #107']);
    assert.equal(p.offTheLine, 1, 'the question ticket');
  });

  it('counts exactly the board\'s "Needs you", holds and faults included', () => {
    const snap = everything();
    const needs = buildBoard({ read: { snapshot: snap }, coordinator: coordinator(), rules: RULES, policy: POLICY }).counts['Needs you'];
    const p = picture(snap);
    assert.equal(p.waiting!.count, needs);
    const piled = p.stations.reduce((n, s) => n + (s.pile?.count ?? 0), 0);
    // A HUMAN ticket is held and the board does not count it; a HUMAN pull request it does.
    const heldPulls = p.stations.flatMap((s) => s.held?.refs ?? []).filter((r) => r.startsWith('PR ')).length;
    assert.equal(piled + p.faults!.count + heldPulls, needs);
    assert.deepEqual([p.waiting!.oldestAt, p.waiting!.oldestRef], ['2026-09-08T00:00:00Z', '#6']);
  });

  it('says what each station does, how far the loop goes by itself, and what is paused', () => {
    const p = picture(snapshot(), { paused: { review: { by: 'octocat', at: 'T' } } });
    assert.deepEqual(p.stations.map((s) => s.stage), ['shape', 'assess', 'sweep', 'review', 'fix', 'merge', 'close', 'release', 'verify']);
    assert.equal(p.stopAfter, 'close');
    assert.deepEqual(p.stations.filter((s) => s.beyondStop).map((s) => s.stage), ['release', 'verify']);
    assert.deepEqual(at(p, 'review').paused, { by: 'octocat', at: 'T' });
  });

  it('shows what the last pass found blocked, with the first line of why', () => {
    const blocked: StageReport = {
      stage: 'review', rung: '-', counts: { queue: 1, dispatched: 0, produced: 0, blocked: 1, waiting: 0 }, notes: [],
      items: [{ ref: 'PR #107', decision: 'blocked', reason: 'no runtime is ready\nand why' }],
    };
    const p = picture(everything(), { loop: { lastPass: { ...pass('blocked'), stages: [blocked] } } });
    assert.deepEqual(at(p, 'review').blocked, [{ ref: 'PR #107', title: 'pr 107', reason: 'no runtime is ready' }]);
    assert.deepEqual(at(p, 'review').queued, []);
  });
});

describe('runs are shown at their stations', () => {
  it('shows several runs at one station, and what has no stage apart', () => {
    const { loop: _loop, ...approved } = run('x', '#1', { taskId: 'approved-task', runtime: 'codex-cloud' });
    const p = picture(snapshot({ pulls: [pull(101), pull(102)] }), {
      runs: [
        fact(run('review', 'PR #101')),
        fact(run('review', 'PR #102', { runtime: 'claude-local' })),
        fact(approved),
      ],
    });
    assert.deepEqual(at(p, 'review').runs.map((r) => [r.ref, r.title, r.provider, r.state, r.canStop]), [
      ['PR #101', 'pr 101', 'openai', 'working', true],
      ['PR #102', 'pr 102', 'claude', 'no-steps', true],
    ]);
    assert.deepEqual(p.otherRuns.map((r) => [r.stage, r.state, r.canStop]), [[undefined, 'no-steps', false]]);
    assert.deepEqual(at(p, 'review').queued, []);
  });

  it('tells a quiet, a lost and an uncertain run apart from a working one', () => {
    const state = (f: RunFact) => at(picture(snapshot(), { runs: [f] }), 'fix').runs[0]!;
    const heard = (ago: number) => ({ lastHeardAt: minutesAgo(ago), doing: 'running npm', steps: [], ticks: new Map(), whole: true });
    const old = run('fix', 'PR #1', { startedAt: minutesAgo(30) });
    assert.deepEqual([state(fact(old, { heard: heard(9) })).state, state(fact(old, { heard: heard(9) })).doing], ['working', 'running npm']);
    assert.deepEqual([state(fact(old, { heard: heard(10) })).state, state(fact(old, { heard: heard(10) })).doing], ['quiet', undefined]);
    assert.equal(state(fact(old)).state, 'quiet', 'nothing heard since it started');
    assert.equal(state(fact({ ...old, runtime: 'claude-local' })).state, 'no-steps', 'a runtime that reports nothing is never quiet');
    assert.equal(state(fact(old, { lost: true })).state, 'lost');
    assert.equal(state(fact(old, { lost: true })).canStop, false);
    assert.equal(state(fact({ ...old, status: 'remote-uncertain' })).state, 'uncertain');
  });

  it('turns a run that lost its dispatcher into something to settle', () => {
    const p = picture(snapshot({ pulls: [pull(101)] }), { runs: [fact(run('review', 'PR #101', { taskId: 'loop-review-pr101-aaaa' }), { lost: true })] });
    assert.equal(at(p, 'review').pile!.ask, 'settle-run');
    assert.equal(p.waiting!.count, 1);
  });

  it('gives a usual time only from three past runs of the same stage and model, measured by the provider', () => {
    const past = [ended('review', 10), ended('review', 20), ended('fix', 99), ended('review', 99, { settings: { ...run('review', '#1').settings, resolved: { model: 'other', effort: 'high' } } })];
    const usual = (runs: RunRecord[]) => at(picture(snapshot(), { runs: [fact(run('review', 'PR #1'))], usual: usualTimes(runs) }), 'review').runs[0]!.usual;
    assert.equal(usual(past), undefined);
    assert.deepEqual(usual([...past, ended('review', 60)]), { ms: 20 * 60_000, runs: 3 });
  });
});

describe('the loop says only what its records show', () => {
  const lastPass = { ...pass('stalled', 'review stage 1 item(s) waited 3 consecutive passes'), endedAt: minutesAgo(5) };
  const loop = (over: Partial<ProjectInput>) => picture(snapshot(), over).loop;

  it('is in a pass only when a run in flight belongs to the live loop process', () => {
    const armed = { intervalSeconds: 900 };
    assert.equal(loop({ loop: {} }).state, 'not-armed');
    assert.equal(loop({ loop: { armed } }).state, 'off');
    assert.equal(loop({ loop: { armed, pid: 41, lastPass } }).state, 'between');
    assert.equal(loop({ loop: { armed, pid: 41, lastPass } }).nextPassAt, new Date(NOW.getTime() + 10 * 60_000).toISOString());
    const running = loop({ loop: { armed, pid: 41 }, runs: [fact(run('fix', 'PR #1')), fact(run('review', 'PR #2'))] });
    assert.equal(running.state, 'in-pass');
    assert.deepEqual(running.stagesNow, ['review', 'fix']);
    assert.equal(loop({ loop: { armed, pid: 7 }, runs: [fact(run('fix', 'PR #1'))] }).state, 'between', 'a run another process dispatched');
  });

  it('takes the pass, its stage and the next start from the loop\'s own record', () => {
    const armed = { intervalSeconds: 900 };
    const held = { version: 1 as const, pid: 41 };
    // A pass with nothing dispatched yet: without the record it would read as between passes.
    const current = { ...held, state: 'pass' as const, startedAt: minutesAgo(3), stage: 'assess', stageAt: minutesAgo(1) };
    const planning = loop({ loop: { armed, pid: 41, lastPass, current } });
    assert.deepEqual([planning.state, planning.passStartedAt, planning.stagesNow, planning.nextPassAt], ['in-pass', minutesAgo(3), ['assess'], undefined]);
    // With runs in flight their stages are where the work is, not the last one the record took up.
    const beside = loop({ loop: { armed, pid: 41, current }, runs: [fact(run('shape', '#1'))] });
    assert.deepEqual(beside.stagesNow, ['shape']);
    const waiting = loop({ loop: { armed, pid: 41, lastPass, current: { ...held, state: 'waiting', nextPassAt: minutesAgo(-2) } } });
    assert.deepEqual([waiting.state, waiting.passStartedAt, waiting.stagesNow, waiting.nextPassAt], ['between', undefined, [], minutesAgo(-2)]);
  });

  it('names a stall by the stages whose streak reached the store\'s limit, leaving paused ones out', () => {
    const facts = { lastPass, streaks: { review: 3, fix: 1, shape: 53 } };
    assert.deepEqual(loop({ loop: facts, paused: { shape: { by: 'o', at: 'T' } } }).stall,
      { passes: 3, stages: ['review'], because: lastPass.because });
    assert.equal(loop({ loop: { lastPass, streaks: { fix: 1 } } }).stall, undefined);
  });
});

describe('a window shows what admission would let through now', () => {
  const policy: SubscriptionPolicy = {
    subscriptionId: 'claude-max', fiveHourThresholdPercent: 60, weeklyThresholdPercent: 70, safetyMarginPercent: 5,
    maxReadingAgeSeconds: 300, applicableWindows: ['five-hour', 'weekly'], weeklyRampHours: 24,
  };
  const window = (kind: UsageWindow['kind'], usedPercent: number, resetsAt?: string): UsageWindow =>
    ({ kind, usedPercent, vendorLabel: kind, ...(resetsAt ? { resetsAt } : {}) });
  const reading = (windows: UsageWindow[], observedAt = minutesAgo(1)): UsageReading =>
    ({ subscriptionId: 'claude-max', observedAt, source: 'fixture', windows });
  const reservation: Reservation = {
    id: 'res_1', subscriptionId: 'claude-max', taskId: 't', runId: 'run_1', createdAt: minutesAgo(2), state: 'held',
    estimate: { fiveHourPercent: 8, weeklyPercent: 2, uncertaintyPercent: 1, basis: 'operator-bound', detail: '' },
  };

  it('counts the margin, the reservations and the weekly ramp', () => {
    const [five, week] = windowPictures([{
      subscription: 'claude-max', policy, reservations: [reservation],
      reading: reading([window('five-hour', 20), window('weekly', 50, '2026-09-19T00:00:00Z')]),
    }], NOW);
    assert.deepEqual([five!.provider, five!.limitPercent, five!.reservedPercent, five!.roomPercent, five!.stale], ['claude', 60, 9, 26, false]);
    // Twelve hours to a reset on a 24 h ramp: halfway from 70 to 100.
    assert.deepEqual([week!.limitPercent, week!.reservedPercent, week!.roomPercent, week!.resetsAt], [85, 3, 27, '2026-09-19T00:00:00.000Z']);
  });

  it('shows declared windows only, and marks a reading too old to act on', () => {
    const weeklyOnly = { ...policy, subscriptionId: 'openai-codex', applicableWindows: ['weekly' as const] };
    const shown = windowPictures([{
      subscription: 'openai-codex', policy: weeklyOnly, reservations: [],
      reading: reading([window('five-hour', 99), window('weekly', 40)], minutesAgo(6)),
    }], NOW);
    assert.deepEqual(shown.map((w) => [w.provider, w.kind, w.stale]), [['openai', 'weekly', true]]);
    assert.deepEqual(windowPictures([{ subscription: 'claude-max', policy, reservations: [] }], NOW), []);
    assert.deepEqual(windowPictures([{ subscription: 'claude-max', policy, reservations: [], reading: reading([window('weekly', 1)]) }], NOW)
      .map((w) => w.kind), ['weekly']);
  });
});

describe('the deeper views', () => {
  it('lays past runs on one axis, ended by the provider\'s time and never by a later record write', () => {
    const delivered = ended('review', 10, { delivery: { status: 'delivered', reason: 'r', evidence: [] } });
    const unsettled = ended('review', 10);
    const stopped = ended('fix', 10);
    const refused = ended('fix', 10, { status: 'quota-waiting', runtimeDispatched: false });
    const lost = run('sweep', '#1');
    const { timing: _timing, ...unknownEnd } = ended('shape', 10, { startedAt: minutesAgo(30) });
    const rows = pastRuns([delivered, unsettled, stopped, refused, unknownEnd as RunRecord].map((r) => fact(r)).concat(fact(lost, { lost: true })),
      new Set([stopped.id]), NOW.getTime() - 12 * 3_600_000, NOW.getTime());
    assert.deepEqual(rows.map((r) => [r.id, r.end, r.endedAt !== undefined]), [
      [delivered.id, 'confirmed', true], [unsettled.id, 'unconfirmed', true], [stopped.id, 'stopped', true],
      [unknownEnd.id, 'unconfirmed', false], [lost.id, 'lost', false],
    ]);
    const reading = (observedAt: string, usedPercent: number): UsageReading =>
      ({ subscriptionId: 'claude-max', observedAt, source: 'fixture', windows: [{ kind: 'weekly', usedPercent, vendorLabel: 'week' }] });
    const history = historyPicture({
      from: NOW.getTime() - 3 * 3_600_000, to: NOW.getTime(),
      projects: [{ id: 'larkspur', runs: [fact(delivered)], stopped: new Set(), passes: [
        { id: 'pass_old', startedAt: minutesAgo(600), result: 'progress', started: 1 }, { id: 'pass_new', startedAt: minutesAgo(30), result: 'waiting', started: 0 },
      ] }],
      windows: [{
        subscription: 'claude-max', reservations: [], reading: reading(minutesAgo(1), 30), readings: [reading(minutesAgo(60), 20), reading(minutesAgo(1), 30)],
        policy: { subscriptionId: 'claude-max', fiveHourThresholdPercent: 60, weeklyThresholdPercent: 70, safetyMarginPercent: 5, maxReadingAgeSeconds: 300, applicableWindows: ['weekly'] },
      }],
    });
    assert.deepEqual(history.projects[0]!.passes.map((p) => p.id), ['pass_new']);
    assert.deepEqual(history.windows, [{ provider: 'claude', subscription: 'claude-max', kind: 'weekly', limitPercent: 70,
      points: [[minutesAgo(60), 20], [minutesAgo(1), 30]] }]);
  });

  it('details one run with its past, its pulse and what really ran', () => {
    const past = [ended('review', 10), ended('review', 20)];
    const live = run('review', 'PR #1', {
      startedAt: minutesAgo(10),
      settings: { requested: { model: 'm', effort: 'high' }, resolved: { model: 'm', effort: 'high' }, observed: { model: 'm-2', effort: 'unknown' } },
    });
    const tick = Math.floor(Date.parse(minutesAgo(10)) / 10_000);
    const heard = { lastHeardAt: minutesAgo(1), steps: [{ at: 'T', what: 'running npm' }], ticks: new Map([[tick, 2], [tick + 59, 3]]), whole: true };
    const ctx = { titles: new Map(), usual: usualTimes(past), stopped: new Set<string>(), files: ['dispatch-request.json'], now: NOW };
    const detail = runDetail(fact(live, { heard }), ctx);
    assert.deepEqual(detail.past.map((p) => [p.ms, p.end]), [[600_000, 'unconfirmed'], [1_200_000, 'unconfirmed']]);
    assert.equal(detail.pulse!.counts.reduce((a, b) => a + b, 0), 5);
    assert.ok(detail.pulse!.counts.length <= 60);
    assert.deepEqual(detail.settings, { requested: 'm · high', ran: 'm-2' });
    assert.deepEqual([detail.end, detail.canRedispatch, detail.steps.length], ['running', false, 1]);
    assert.equal(runDetail(fact(live, { heard: { ...heard, whole: false } }), ctx).pulse, undefined);
    const done = runDetail(fact(ended('review', 5)), ctx);
    assert.deepEqual([done.state, done.canStop, done.canRedispatch], ['quiet', false, true]);
  });

  it('counts one mark per run for each variant, with the operator\'s verdict over a derived one', () => {
    const a = ended('review', 10);
    const b = ended('review', 30);
    const scored = card('card_a', { stage: 'review', item: 'PR #1', workType: 'bug', findings: 0 }, {
      runIds: [a.id, b.id], settings: { requested: { model: 'm', effort: 'high' }, resolved: { model: 'm', effort: 'high' }, observed: { model: 'm', effort: 'high' }, prompt: { template: 'review', digest: 'abcdef0123456789' } },
    });
    const verdict = { cardId: 'card_a', item: 'PR #1', stage: 'review', workType: 'bug', detail: '' };
    const p = improvePicture([{
      id: 'larkspur', repo: 'example-org/larkspur', cards: [scored], runs: new Map([a, b].map((r) => [r.id, r])), lost: new Set(), policy: POLICY,
      verdicts: [
        { ...verdict, source: 'explicit', verdict: 'rejected', by: 'octocat', reason: 'r', at: 'T' },
        { ...verdict, source: 'derived', verdict: 'accepted', rule: 'merged', event: { type: 'merged', id: '#1', actor: 'o', at: 'T' } },
      ],
      pulls: [{ number: 5, title: 'improve review', headRefName: 'improve/review-pi-local-m-high-abcdef01' }, { number: 6, title: 'other', headRefName: 'ticket/1' }],
    }]).projects[0]!;
    const variant = p.stages[0]!.variants[0]!;
    assert.deepEqual([p.stages[0]!.stage, variant.model, variant.effort, variant.prompt, variant.medianMs], ['review', 'm', 'high', 'abcdef01', 20 * 60_000]);
    assert.deepEqual(variant.marks.map((m) => [m.run, m.verdict, m.source, m.ms]), [
      [a.id, undefined, undefined, 600_000], [b.id, 'rejected', 'explicit', 1_800_000],
    ]);
    assert.deepEqual(p.proposals, [{ ref: 'PR #5', title: 'improve review', url: 'https://github.com/example-org/larkspur/pull/5', stage: 'review' }]);
    assert.deepEqual(p.trust.map((t) => [t.workType, t.stopAfter, t.stages.map((s) => s.stage)]), [['bug', 'review', ['review']]]);
  });
  it('says how many runs a setting has when it shows only the latest of them', () => {
    const of = (n: number): [number | undefined, number] => {
      const runs = Array.from({ length: n }, (_, i) => ({ ...ended('review', 10), id: `run_${i}` }));
      const variant = improvePicture([{
        id: 'larkspur', repo: 'example-org/larkspur', cards: [card('card_a', { stage: 'review', item: 'PR #1', workType: 'bug' }, { runIds: runs.map((r) => r.id) })],
        runs: new Map(runs.map((r) => [r.id, r])), lost: new Set(), policy: POLICY, verdicts: [], pulls: [],
      }]).projects[0]!.stages[0]!.variants[0]!;
      return [variant.total, variant.marks.length];
    };
    assert.deepEqual([of(60), of(61)], [[undefined, 60], [61, 60]]);
  });
  it('counts a review model as in use from the review ladder and its effort by size', () => {
    const policy = parseStoreConfig(fixtureStoreConfig({ effortBandRows: ['| pi-local | model-other-1 | low | 10 | any | 0 | 1 |'] }));
    const inUse = (model: string, effort: string): boolean => {
      const r = ended('review', 10, { settings: { requested: { model, effort }, resolved: { model, effort }, observed: { model: 'unknown', effort: 'unknown' } } });
      return improvePicture([{
        id: 'larkspur', repo: 'example-org/larkspur', cards: [card('card_a', { stage: 'review', item: 'PR #1', workType: 'bug' }, { runIds: [r.id] })],
        runs: new Map([[r.id, r]]), lost: new Set(), policy, verdicts: [], pulls: [],
      }]).projects[0]!.stages[0]!.variants[0]!.inUse;
    };
    assert.deepEqual([inUse('model-other-1', 'high'), inUse('model-other-1', 'low'), inUse('model-other-2', 'low')], [true, true, false]);
  });
});

describe('a project with no board', () => {
  it('claims neither that nothing waits nor that nothing is off the line', () => {
    const p = projectPicture({
      id: 'larkspur', name: 'larkspur', repo: 'example-org/larkspur', store: { state: 'none', refreshing: true }, records: 'ready',
      runs: [], usual: new Map(), paused: {}, loop: {}, passes: [], now: NOW,
    });
    assert.deepEqual(['waiting' in p, 'offTheLine' in p], [false, false]);
  });
});
