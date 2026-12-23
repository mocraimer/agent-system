import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, it } from 'node:test';
import {
  DEFAULT_POLICY, activeReservations, admit, admitWithReading, getPolicy, listReservations,
  markOutstanding, releaseReservation, savePolicy, sweepStrandedReservations, windowRoom,
} from './admission.js';
import type { AdmissionRequest, UsageEstimate } from './admission.js';
import { sandbox } from './testkit.js';
import type { Sandbox } from './testkit.js';
import type { UsageReading, UsageResult } from './usage.js';
import { classifyWindow } from './usage.js';
import { withLock } from './store.js';

let box: Sandbox | undefined;
afterEach(() => {
  box?.cleanup();
  box = undefined;
});

// A subscription metered on both windows, so these cases exercise the two-window
// path. Named for the real one it stands in for: the Claude side must behave
// exactly as it did before per-subscription windows existed.
const SUB = 'claude-max';

function reading(fiveHour: number, weekly: number, observedAt = new Date().toISOString()): UsageReading {
  return {
    subscriptionId: SUB,
    observedAt,
    source: 'test',
    windows: [
      { kind: 'five-hour', usedPercent: fiveHour, windowDurationMins: 300, vendorLabel: 'primary', resetsAt: '2026-09-09T01:00:00Z' },
      { kind: 'weekly', usedPercent: weekly, windowDurationMins: 10080, vendorLabel: 'secondary', resetsAt: '2026-09-11T01:00:00Z' },
    ],
  };
}

const ESTIMATE: UsageEstimate = {
  fiveHourPercent: 2,
  weeklyPercent: 1,
  basis: 'comparable-history',
  uncertaintyPercent: 1,
  detail: '7 prior pi-local runs, p90',
};

function req(over: Partial<AdmissionRequest> = {}): AdmissionRequest {
  return {
    subscriptionId: SUB,
    taskId: 'task_1',
    runId: 'run_1',
    estimate: ESTIMATE,
    readUsage: (): UsageResult => ({ ok: true, reading: reading(10, 10) }),
    ...over,
  };
}

describe('window classification', () => {
  it('classifies by duration, not by position', () => {
    assert.equal(classifyWindow(300, 'secondary'), 'five-hour');
    assert.equal(classifyWindow(10080, 'primary'), 'weekly');
  });

  it('falls back to the vendor label when no duration is reported', () => {
    assert.equal(classifyWindow(undefined, 'five_hour'), 'five-hour');
    assert.equal(classifyWindow(undefined, 'seven_day'), 'weekly');
    assert.equal(classifyWindow(undefined, 'mystery_bucket'), 'other');
  });
});

describe('thresholds', () => {
  it('normal direct reservation reuses the dispatcher synchronous fence without nested blocking', () => {
    box = sandbox();
    const decision = withLock('dispatch', () => admitWithReading(req(), { ok: true, reading: reading(10, 10) }));
    assert.equal(decision.admitted, true); assert.equal(listReservations().length, 1);
  });
  it('defaults to the operator-chosen 60 / 40', () => {
    box = sandbox();
    const p = getPolicy(SUB);
    assert.equal(p.fiveHourThresholdPercent, 60);
    assert.equal(p.weeklyThresholdPercent, 40);
    assert.equal(DEFAULT_POLICY.fiveHourThresholdPercent, 60);
  });

  it('admits below both thresholds', async () => {
    box = sandbox();
    const d = await admit(req());
    assert.equal(d.admitted, true);
    assert.ok(d.reservationId);
  });

  it('refuses when the five-hour window is at its threshold', async () => {
    box = sandbox();
    const d = await admit(req({ readUsage: () => ({ ok: true, reading: reading(60, 5) }) }));
    assert.equal(d.admitted, false);
    assert.equal(d.outcome?.kind, 'quota-waiting');
    assert.match(d.outcome?.summary ?? '', /five-hour/);
  });

  it('refuses when only the weekly window is at its threshold', async () => {
    box = sandbox();
    const d = await admit(req({ readUsage: () => ({ ok: true, reading: reading(5, 40) }) }));
    assert.equal(d.admitted, false, 'a job must fit BOTH windows, not just the one being watched');
    assert.match(d.outcome?.summary ?? '', /weekly/);
  });

  it('defers a job too large for the remaining allowance even below the thresholds', async () => {
    box = sandbox();
    const d = await admit(req({
      readUsage: () => ({ ok: true, reading: reading(30, 10) }),
      estimate: { ...ESTIMATE, fiveHourPercent: 40, weeklyPercent: 1 },
    }));
    assert.equal(d.admitted, false, 'usage is under 60% but the job would cross it');
    assert.match(d.outcome?.summary ?? '', /does not fit the five-hour window/);
  });

  it('honours an operator-changed threshold', async () => {
    box = sandbox();
    savePolicy({ subscriptionId: SUB, ...DEFAULT_POLICY, fiveHourThresholdPercent: 20 });
    const d = await admit(req({ readUsage: () => ({ ok: true, reading: reading(18, 5) }) }));
    assert.equal(d.admitted, false);
  });
});

// Holds the decision in docs/adr/20261015-subscription-windows-are-declared.md.
describe('unusable readings never become headroom', () => {
  it('blocks when usage cannot be read', async () => {
    box = sandbox();
    const d = await admit(req({
      readUsage: () => ({
        ok: false,
        unavailable: {
          subscriptionId: SUB, attemptedAt: new Date().toISOString(), source: 'codex app-server',
          reason: 'failed to initialize sqlite state runtime',
          operatorAction: 'Run `codex login`, then retry.',
        },
      }),
    }));
    assert.equal(d.admitted, false);
    assert.equal(d.outcome?.kind, 'quota-waiting');
    assert.match(d.outcome?.nextAction ?? '', /codex login/);
  });

  it('blocks on a stale reading rather than reusing it', async () => {
    box = sandbox();
    const old = new Date(Date.now() - 3600_000).toISOString();
    const d = await admit(req({ readUsage: () => ({ ok: true, reading: reading(1, 1, old) }) }));
    assert.equal(d.admitted, false);
    assert.match(d.outcome?.summary ?? '', /old; the policy allows/);
  });

  it('blocks when a required window is absent rather than assuming it is empty', async () => {
    box = sandbox();
    const partial: UsageReading = {
      subscriptionId: SUB, observedAt: new Date().toISOString(), source: 'test',
      windows: [{ kind: 'five-hour', usedPercent: 1, windowDurationMins: 300, vendorLabel: 'primary' }],
    };
    const d = await admit(req({ readUsage: () => ({ ok: true, reading: partial }) }));
    assert.equal(d.admitted, false);
    assert.match(d.outcome?.summary ?? '', /no weekly window/);
  });

  it('quotes the usage line it could not read when that line leaves a declared window missing', async () => {
    box = sandbox();
    const unread = 'Current session: 20% used, 43m of 5h';
    const partial: UsageReading = {
      subscriptionId: SUB, observedAt: new Date().toISOString(), source: 'test',
      windows: [{ kind: 'weekly', usedPercent: 9, vendorLabel: 'Current week (all models)' }],
      unrecognizedLines: [unread],
    };
    const d = await admit(req({ readUsage: () => ({ ok: true, reading: partial }) }));
    assert.equal(d.admitted, false);
    assert.match(d.outcome?.summary ?? '', /no five-hour window/);
    assert.ok((d.outcome?.summary ?? '').includes(`"${unread}"`), d.outcome?.summary);
    // Undeclaring the window would remove the five-hour check, so the advice is to fix the reading.
    assert.match(d.outcome?.nextAction ?? '', /[Uu]pdate the usage parser/);
    assert.match(d.outcome?.nextAction ?? '', /Keep the five-hour window declared/);
    assert.doesNotMatch(d.outcome?.nextAction ?? '', /changes the declared windows/);
  });

  it('quotes an unread line so it neither mentions anyone nor plants a hidden marker on GitHub', async () => {
    box = sandbox();
    const partial: UsageReading = {
      subscriptionId: SUB, observedAt: new Date().toISOString(), source: 'test',
      windows: [{ kind: 'weekly', usedPercent: 9, vendorLabel: 'Current week (all models)' }],
      unrecognizedLines: ['Current session: ask @octocat <!-- fixture-loop-status -->'],
    };
    const summary = (await admit(req({ readUsage: () => ({ ok: true, reading: partial }) }))).outcome?.summary ?? '';
    assert.match(summary, /Current session: ask/);
    assert.doesNotMatch(summary, /@octocat|<!--/);
  });

  it('quotes an unreadable reset time the same way in the ramp note', () => {
    const { rampNote } = windowRoom(
      { ...DEFAULT_POLICY, subscriptionId: SUB, weeklyRampHours: 24 }, 'weekly',
      { kind: 'weekly', usedPercent: 9, vendorLabel: 'Current week (all models)', resetsAt: 'soon @octocat <!-- x -->' },
      new Date().toISOString(), 0, new Date(),
    );
    assert.match(rampNote ?? '', /reset time is unreadable \("soon/);
    assert.doesNotMatch(rampNote ?? '', /@octocat|<!--/);
  });

  it('blocks when there is no basis for an estimate', async () => {
    box = sandbox();
    const d = await admit(req({
      estimate: { fiveHourPercent: 0, weeklyPercent: 0, basis: 'none', uncertaintyPercent: 0, detail: 'no comparable runs' },
    }));
    assert.equal(d.admitted, false);
    assert.match(d.outcome?.nextAction ?? '', /calibration/);
  });

  /**
   * The estimate is settled before the vendor is called at all. Without this the
   * refusal an operator sees depends on whether a vendor CLI happens to be
   * installed and authenticated, which is neither their problem nor a fact about
   * their request.
   */
  it('refuses a basis-less estimate without reading usage', async () => {
    box = sandbox();
    let readAttempts = 0;
    const d = await admit(req({
      estimate: { fiveHourPercent: 0, weeklyPercent: 0, basis: 'none', uncertaintyPercent: 0, detail: 'no comparable runs' },
      readUsage: () => {
        readAttempts++;
        return {
          ok: false,
          unavailable: {
            subscriptionId: SUB, attemptedAt: new Date().toISOString(), source: 'codex app-server',
            reason: 'spawn codex ENOENT',
            operatorAction: 'Install and authenticate the vendor CLI, then retry.',
          },
        };
      },
    }));
    assert.equal(d.admitted, false);
    assert.equal(readAttempts, 0, 'a request that cannot be admitted must not spend a vendor call');
    assert.match(d.outcome?.summary ?? '', /No usable usage estimate/);
    assert.doesNotMatch(d.outcome?.summary ?? '', /ENOENT/);
  });

  it('admits a cold start once a bounded calibration is approved', async () => {
    box = sandbox();
    const d = await admit(req({
      estimate: {
        fiveHourPercent: 1, weeklyPercent: 0.5, basis: 'calibration-approval',
        uncertaintyPercent: 1, detail: 'operator approved a 1% calibration run',
      },
    }));
    assert.equal(d.admitted, true);
  });
});

describe('reservations', () => {
  it('reads usage concurrently, but claims reservations against current shared headroom', async () => {
    box = sandbox();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reads = 0;
    const readUsage = async (): Promise<UsageResult> => {
      if (++reads === 2) release();
      await gate;
      return { ok: true, reading: reading(30, 5) };
    };
    const decisions = await Promise.all(['run_a', 'run_b'].map((runId) => admit(req({ runId, readUsage,
      estimate: { ...ESTIMATE, fiveHourPercent: 20, uncertaintyPercent: 0 } }))));
    assert.equal(decisions.filter((decision) => decision.admitted).length, 1);
    assert.equal(activeReservations(SUB).length, 1);
  });

  it('keeps uncertainty reserved for every admitted job, not just the next estimate', async () => {
    box = sandbox();
    const estimate = { ...ESTIMATE, fiveHourPercent: 10, uncertaintyPercent: 10 };
    const first = await admit(req({ runId: 'run_a', estimate, readUsage: () => ({ ok: true, reading: reading(20, 0) }) }));
    assert.equal(first.admitted, true);
    const second = await admit(req({ runId: 'run_b', estimate, readUsage: () => ({ ok: true, reading: reading(20, 0) }) }));
    assert.equal(second.admitted, false, 'two 20-point bounds cannot fit 35 points of headroom');
    assert.equal(second.windows.find((window) => window.kind === 'five-hour')?.reservedPercent, 20);
  });

  it('refuses a reading for a different account', async () => {
    box = sandbox();
    const decision = await admit(req({ readUsage: () => ({ ok: true, reading: { ...reading(0, 0), subscriptionId: 'other' } }) }));
    assert.equal(decision.admitted, false);
    assert.match(decision.outcome?.summary ?? '', /belongs to other/);
    assert.deepEqual(listReservations(), []);
  });

  it('holds headroom so a second dispatcher cannot spend it twice', async () => {
    box = sandbox();
    const big = { ...ESTIMATE, fiveHourPercent: 20, uncertaintyPercent: 0 };
    const first = await admit(req({ runId: 'run_a', estimate: big, readUsage: () => ({ ok: true, reading: reading(30, 5) }) }));
    assert.equal(first.admitted, true);
    // 60 - 30 used - 20 reserved - 5 margin = 5 available; a second 20% job cannot fit.
    const second = await admit(req({ taskId: 'task_2', runId: 'run_b', estimate: big, readUsage: () => ({ ok: true, reading: reading(30, 5) }) }));
    assert.equal(second.admitted, false, 'the first reservation must still be counted');
    assert.match(second.outcome?.summary ?? '', /reserved 20/);
  });

  it('frees headroom when released', async () => {
    box = sandbox();
    const big = { ...ESTIMATE, fiveHourPercent: 20, uncertaintyPercent: 0 };
    const first = await admit(req({ runId: 'run_a', estimate: big, readUsage: () => ({ ok: true, reading: reading(30, 5) }) }));
    releaseReservation(first.reservationId!, 'run finished; no future headroom needed');
    const second = await admit(req({ taskId: 'task_2', runId: 'run_b', estimate: big, readUsage: () => ({ ok: true, reading: reading(30, 5) }) }));
    assert.equal(second.admitted, true);
    assert.equal(activeReservations(SUB).length, 1);
  });

  it('keeps holding headroom for a job whose cancellation was not confirmed', async () => {
    box = sandbox();
    const big = { ...ESTIMATE, fiveHourPercent: 20, uncertaintyPercent: 0 };
    const first = await admit(req({ runId: 'run_a', estimate: big, readUsage: () => ({ ok: true, reading: reading(30, 5) }) }));
    markOutstanding(first.reservationId!, 'vendor returned no cancellation confirmation');
    const second = await admit(req({ taskId: 'task_2', runId: 'run_b', estimate: big, readUsage: () => ({ ok: true, reading: reading(30, 5) }) }));
    assert.equal(second.admitted, false, 'an unconfirmed remote job must not have its headroom reused');
    assert.equal(activeReservations(SUB)[0]?.state, 'outstanding');
  });

  it('says which part of the reserved room belongs to runs with an unconfirmed end', async () => {
    box = sandbox();
    const est = { ...ESTIMATE, fiveHourPercent: 10, uncertaintyPercent: 1 };
    const take = (runId: string) => admit(req({ taskId: `task_${runId}`, runId, estimate: est, readUsage: () => ({ ok: true, reading: reading(5, 5) }) }));
    const first = await take('run_a');
    const second = await take('run_b');
    assert.equal(second.windows[0]?.outstanding, undefined, 'a run in flight is not one with an unconfirmed end');
    markOutstanding(first.reservationId!, 'its end was not confirmed');
    const five = (await take('run_c')).windows.find((w) => w.kind === 'five-hour')!;
    assert.equal(five.reservedPercent, 22);
    assert.deepEqual(five.outstanding, { percent: 11, runs: ['run_a'] });
  });

  for (const transition of [markOutstanding, releaseReservation]) {
    it(`${transition.name} leaves a released reservation unchanged`, async (t) => {
      box = sandbox();
      const admitted = await admit(req());
      assert.ok(admitted.reservationId);
      t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-09-12T00:00:00Z') });
      const released = releaseReservation(admitted.reservationId, 'run finished');
      assert.ok(released);
      assert.equal(released.state, 'released');
      assert.equal(released.releasedAt, '2026-09-12T00:00:00.000Z');
      assert.equal(released.note, 'run finished');

      t.mock.timers.tick(1000);
      const result = transition(admitted.reservationId, 'late update');
      assert.deepEqual(result, released);
      assert.deepEqual(listReservations(SUB), [released]);
      assert.deepEqual(activeReservations(SUB), []);
    });

    it(`${transition.name} does not create a missing reservation`, () => {
      box = sandbox();
      assert.equal(transition('res_missing', 'late update'), undefined);
      assert.deepEqual(listReservations(SUB), []);
    });
  }

  it('releases an outstanding reservation once its work settles', async (t) => {
    box = sandbox();
    const admitted = await admit(req());
    assert.ok(admitted.reservationId);
    const outstanding = markOutstanding(admitted.reservationId, 'cancellation unconfirmed');
    assert.ok(outstanding);
    assert.equal(outstanding.state, 'outstanding');
    assert.deepEqual(activeReservations(SUB), [outstanding]);

    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-09-12T00:00:00Z') });
    const released = releaseReservation(admitted.reservationId, 'completion confirmed');
    assert.deepEqual(released, {
      ...outstanding,
      state: 'released',
      releasedAt: '2026-09-12T00:00:00.000Z',
      note: 'completion confirmed',
    });
    assert.deepEqual(listReservations(SUB), [released]);
    assert.deepEqual(activeReservations(SUB), []);
  });

  it('survives a coordinator restart, because reservations are on disk', async () => {
    box = sandbox();
    const big = { ...ESTIMATE, fiveHourPercent: 20, uncertaintyPercent: 0 };
    await admit(req({ runId: 'run_a', estimate: big, readUsage: () => ({ ok: true, reading: reading(30, 5) }) }));
    // A restart is exactly this: new process state, same directory.
    assert.equal(listReservations(SUB).length, 1);
    const second = await admit(req({ taskId: 'task_2', runId: 'run_b', estimate: big, readUsage: () => ({ ok: true, reading: reading(30, 5) }) }));
    assert.equal(second.admitted, false);
  });

  it('keeps separate subscriptions separate', async () => {
    box = sandbox();
    const big = { ...ESTIMATE, fiveHourPercent: 20, uncertaintyPercent: 0 };
    await admit(req({ runId: 'run_a', estimate: big, readUsage: () => ({ ok: true, reading: reading(30, 5) }) }));
    const otherReading: UsageReading = { ...reading(30, 5), subscriptionId: 'another-account' };
    const other = await admit(req({
      subscriptionId: 'another-account', taskId: 'task_2', runId: 'run_b', estimate: big,
      readUsage: () => ({ ok: true, reading: otherReading }),
    }));
    assert.equal(other.admitted, true, 'a different account has its own allowance');
  });

  it('counts external account usage, not just its own reservations', async () => {
    box = sandbox();
    // Nothing reserved locally, but the account is already busy from elsewhere.
    const d = await admit(req({ readUsage: () => ({ ok: true, reading: reading(58, 5) }) }));
    assert.equal(d.admitted, false);
    assert.match(d.outcome?.summary ?? '', /used 58/);
  });

  it('admits again after a window reset lowers the reading', async () => {
    box = sandbox();
    const before = await admit(req({ readUsage: () => ({ ok: true, reading: reading(59, 5) }) }));
    assert.equal(before.admitted, false);
    const after = await admit(req({ readUsage: () => ({ ok: true, reading: reading(2, 5) }) }));
    assert.equal(after.admitted, true);
  });
});

describe('the decision is shown, not just made', () => {
  it('reports estimate, margin, reservation and reason', async () => {
    box = sandbox();
    const d = await admit(req({ readUsage: () => ({ ok: true, reading: reading(10, 10) }) }));
    const five = d.windows.find((w) => w.kind === 'five-hour')!;
    assert.equal(five.thresholdPercent, 60);
    assert.equal(five.usedPercent, 10);
    assert.equal(five.marginPercent, 5);
    assert.equal(five.estimatePercent, 3); // 2 estimate + 1 uncertainty
    assert.equal(five.availablePercent, 45); // 60 - 10 - 0 - 5
    assert.equal(five.resetsAt, '2026-09-09T01:00:00Z');
    assert.equal(d.estimate.basis, 'comparable-history');
    assert.equal(d.estimate.detail, '7 prior pi-local runs, p90');
  });
});


// Holds the decision in docs/adr/20261223-codex-meters-both-windows.md.
describe('the Codex subscription', () => {
  it('meters both windows, and a reading missing either one blocks', async () => {
    box = sandbox();
    assert.deepEqual(getPolicy('openai-codex').applicableWindows, ['five-hour', 'weekly']);
    const fiveHour = { kind: 'five-hour' as const, usedPercent: 1, vendorLabel: 'primary', windowDurationMins: 300 };
    const weekly = { kind: 'weekly' as const, usedPercent: 10, vendorLabel: 'secondary', windowDurationMins: 10080 };
    const codex = (windows: UsageReading['windows']) => admit(req({
      subscriptionId: 'openai-codex',
      estimate: { ...ESTIMATE, weeklyPercent: 2, uncertaintyPercent: 0 },
      readUsage: () => ({ ok: true, reading: { subscriptionId: 'openai-codex', observedAt: new Date().toISOString(), source: 'codex app-server account/rateLimits/read', windows } }),
    }));
    assert.match((await codex([weekly])).outcome?.summary ?? '', /no five-hour window/);
    assert.match((await codex([fiveHour])).outcome?.summary ?? '', /no weekly window/);
    const both = await codex([fiveHour, weekly]);
    assert.equal(both.admitted, true);
    assert.deepEqual(both.windows.map((w) => [w.kind, w.undeclared]), [['five-hour', undefined], ['weekly', undefined]]);
  });
});

// Holds the decision in docs/adr/20261015-subscription-windows-are-declared.md.
describe('a subscription metered on one window', () => {
  const ACCOUNT = 'weekly-account';
  const declareWeekly = () => {
    box = sandbox();
    savePolicy({ subscriptionId: ACCOUNT, ...DEFAULT_POLICY, applicableWindows: ['weekly'] });
  };

  const weeklyOnly = (weekly: number): UsageReading => ({
    subscriptionId: ACCOUNT,
    observedAt: new Date().toISOString(),
    source: 'codex app-server account/rateLimits/read',
    windows: [{ kind: 'weekly', usedPercent: weekly, vendorLabel: 'primary', windowDurationMins: 10080 }],
  });

  it('admits on the weekly window alone when it fits', async () => {
    declareWeekly();
    const decision = await admit(req({
      subscriptionId: ACCOUNT,
      estimate: { ...ESTIMATE, weeklyPercent: 2, uncertaintyPercent: 0 },
      readUsage: () => ({ ok: true, reading: weeklyOnly(10) }),
    }));
    assert.equal(decision.admitted, true);
    assert.deepEqual(decision.windows.map((w) => w.kind), ['weekly'], 'no five-hour verdict is invented');
  });

  it('refuses when the weekly window is exhausted, margin included', async () => {
    // The absent five-hour window is not a free pass: the one window it does have
    // still has to fit.
    declareWeekly();
    const decision = await admit(req({
      subscriptionId: ACCOUNT,
      estimate: { ...ESTIMATE, weeklyPercent: 1, uncertaintyPercent: 0 },
      readUsage: () => ({ ok: true, reading: weeklyOnly(36) }),
    }));
    assert.equal(decision.admitted, false, '40 threshold - 36 used - 5 margin leaves nothing');
  });

  it('still blocks when the weekly reading it does need is missing', async () => {
    declareWeekly();
    const noWindows: UsageReading = { ...weeklyOnly(10), windows: [] };
    const decision = await admit(req({
      subscriptionId: ACCOUNT,
      readUsage: () => ({ ok: true, reading: noWindows }),
    }));
    assert.equal(decision.admitted, false);
    assert.match(decision.outcome?.summary ?? '', /no weekly window/);
    assert.match(decision.outcome?.nextAction ?? '', /missing reading is not/);
  });

  it('still blocks when the weekly reading is stale', async () => {
    declareWeekly();
    const old = new Date(Date.now() - 3600_000).toISOString();
    const decision = await admit(req({
      subscriptionId: ACCOUNT,
      readUsage: () => ({ ok: true, reading: { ...weeklyOnly(10), observedAt: old } }),
    }));
    assert.equal(decision.admitted, false);
    assert.match(decision.outcome?.summary ?? '', /old/);
  });

  it('still blocks when the reading cannot be taken at all', async () => {
    declareWeekly();
    const decision = await admit(req({
      subscriptionId: ACCOUNT,
      readUsage: () => ({
        ok: false,
        unavailable: {
          subscriptionId: ACCOUNT,
          attemptedAt: new Date().toISOString(),
          source: 'codex app-server account/rateLimits/read',
          reason: 'The rate-limits answer carried no window with a usedPercent.',
          operatorAction: 'Check the plan reports any window at all.',
        },
      }),
    }));
    assert.equal(decision.admitted, false);
  });

  const alsoReportsFiveHour = (fiveHour: number): UsageReading => ({
    ...weeklyOnly(10),
    windows: [
      { kind: 'five-hour', usedPercent: fiveHour, vendorLabel: 'secondary', windowDurationMins: 300 },
      { kind: 'weekly', usedPercent: 10, vendorLabel: 'primary', windowDurationMins: 10080 },
    ],
  });

  it('refuses on a five-hour window it was not declared to meter but the account reports', async () => {
    // Declaring fewer windows narrows what must be *present*. It never licenses
    // admitting past a limit the account is really enforcing — a declaration can be
    // a typo or a plan that changed tier, and the account is the one holding the
    // allowance. Weekly alone would fit here; the undeclared window is what refuses.
    declareWeekly();
    const decision = await admit(req({
      subscriptionId: ACCOUNT,
      estimate: { ...ESTIMATE, weeklyPercent: 2, uncertaintyPercent: 0 },
      readUsage: () => ({ ok: true, reading: alsoReportsFiveHour(90) }),
    }));
    assert.equal(decision.admitted, false, '90% used against a 60% threshold cannot pass');
    assert.equal(decision.reading?.windows.length, 2, 'the unexpected window stays on the record');
  });

  it('marks that window undeclared, so the operator widens the declaration', async () => {
    declareWeekly();
    const decision = await admit(req({
      subscriptionId: ACCOUNT,
      estimate: { ...ESTIMATE, weeklyPercent: 2, uncertaintyPercent: 0 },
      readUsage: () => ({ ok: true, reading: alsoReportsFiveHour(1) }),
    }));
    assert.equal(decision.admitted, true, 'it fits, so it admits');
    const fiveHour = decision.windows.find((w) => w.kind === 'five-hour');
    assert.equal(fiveHour?.undeclared, true, 'flagged as beyond the declaration');
    assert.equal(decision.windows.find((w) => w.kind === 'weekly')?.undeclared, undefined);
  });
});

// Holds the decision in docs/adr/20261015-subscription-windows-are-declared.md.
describe('a policy stored before windows were declared', () => {
  it('does not read as "no window applies"', () => {
    // An empty list would admit work against nothing at all, which is the most
    // permissive possible reading of an older file.
    box = sandbox();
    savePolicy({ subscriptionId: 'legacy-account', ...DEFAULT_POLICY, applicableWindows: [] });
    assert.deepEqual(getPolicy('legacy-account').applicableWindows, ['five-hour', 'weekly']);
  });

  it('keeps an operator\'s narrower declaration', () => {
    box = sandbox();
    savePolicy({ subscriptionId: 'legacy-account', ...DEFAULT_POLICY, applicableWindows: ['weekly'] });
    assert.deepEqual(getPolicy('legacy-account').applicableWindows, ['weekly']);
  });
});

describe('no reservation stays held once its run has stopped', () => {
  for (const runtimeDispatched of [false, true, undefined]) {
    it(`reclaims an unattached reservation only with affirmative never-dispatched proof (${String(runtimeDispatched)})`, async () => {
      box = sandbox();
      const admission = await admit(req());
      const swept = sweepStrandedReservations([{ id: 'run_1', status: 'quota-waiting', reservationId: undefined,
        promptNotSent: true, ...(runtimeDispatched !== undefined ? { runtimeDispatched } : {}) }]);
      assert.equal(swept.length, runtimeDispatched === false ? 1 : 0);
      assert.equal(listReservations()[0]?.state, runtimeDispatched === false ? 'released' : 'held');
      assert.equal(listReservations()[0]?.id, admission.reservationId);
    });
  }

  async function reserve(runId: string): Promise<string> {
    const d = await admit(req({ taskId: `task-${runId}`, runId }));
    assert.equal(d.admitted, true, 'the fixture needs an admitted run to have a reservation');
    return d.reservationId!;
  }

  /**
   * The leak this exists for. A held reservation claims future headroom; once
   * the run stops, what it used shows up in the vendor reading, so holding it
   * counts the same consumption twice and never gives it back.
   */
  it('releases a reservation stranded by a run that completed', async () => {
    box = sandbox();
    const id = await reserve('run_a');
    const swept = sweepStrandedReservations([{ id: 'run_a', status: 'completed', reservationId: id }]);
    assert.deepEqual(swept, [{ reservationId: id, runId: 'run_a', action: 'released' }]);
    assert.equal(listReservations().find((r) => r.id === id)?.state, 'released');
  });

  it('marks a reservation outstanding when the run ended without a settled outcome', async () => {
    box = sandbox();
    const id = await reserve('run_b');
    const swept = sweepStrandedReservations([{ id: 'run_b', status: 'remote-uncertain', reservationId: id }]);
    assert.equal(swept[0]?.action, 'outstanding');
    assert.equal(listReservations().find((r) => r.id === id)?.state, 'outstanding');
  });

  it('leaves a run that is still in flight alone', async () => {
    box = sandbox();
    const id = await reserve('run_c');
    assert.deepEqual(sweepStrandedReservations([{ id: 'run_c', status: 'running', reservationId: id }]), []);
    assert.equal(listReservations().find((r) => r.id === id)?.state, 'held');
  });

  it('marks the reservation of a run whose dispatcher is gone outstanding: nothing gives it back by itself', async () => {
    box = sandbox();
    const id = await reserve('run_k');
    assert.deepEqual(sweepStrandedReservations([{ id: 'run_k', status: 'running', reservationId: id, lost: true }]), [{ reservationId: id, runId: 'run_k', action: 'outstanding' }]);
    assert.equal(listReservations().find((r) => r.id === id)?.state, 'outstanding');
  });

  /**
   * A held reservation with no run behind it may belong to a dispatch still
   * deciding. Releasing it would hand back headroom that is about to be used.
   */
  it('leaves a reservation with no run behind it alone', async () => {
    box = sandbox();
    const id = await reserve('run_d');
    assert.deepEqual(sweepStrandedReservations([]), []);
    assert.equal(listReservations().find((r) => r.id === id)?.state, 'held');
  });

  /**
   * An outstanding reservation keeps its headroom on purpose, and must keep it
   * until something actually confirms the outcome. When reconciliation later
   * does confirm one, nothing else releases it, so it would hold headroom
   * forever.
   */
  it('releases an outstanding reservation once its run is confirmed settled', async () => {
    box = sandbox();
    const id = await reserve('run_f');
    markOutstanding(id, 'remote state could not be confirmed');
    const swept = sweepStrandedReservations([{ id: 'run_f', status: 'completed', reservationId: id }]);
    assert.deepEqual(swept, [{ reservationId: id, runId: 'run_f', action: 'released' }]);
    assert.match(listReservations().find((r) => r.id === id)?.note ?? '', /confirmed completed after being uncertain/);
  });

  it('leaves an outstanding reservation alone while its run stays uncertain', async () => {
    box = sandbox();
    const id = await reserve('run_g');
    markOutstanding(id, 'remote state could not be confirmed');
    assert.deepEqual(sweepStrandedReservations([{ id: 'run_g', status: 'remote-uncertain', reservationId: id }]), []);
    assert.equal(listReservations().find((r) => r.id === id)?.state, 'outstanding');
    assert.equal(listReservations().find((r) => r.id === id)?.note, 'remote state could not be confirmed');
  });

  /**
   * Two records disagreeing about who owns this headroom is not something to
   * resolve by guessing; releasing the wrong reservation hands back allowance
   * that another run is still counting on.
   */
  it('will not settle a reservation whose run id does not match the record', async () => {
    box = sandbox();
    const id = await reserve('run_h');
    assert.deepEqual(sweepStrandedReservations([{ id: 'someone-else', status: 'completed', reservationId: id }]), []);
    assert.equal(listReservations().find((r) => r.id === id)?.state, 'held');
  });

  it('does not disturb a reservation that was already settled', async () => {
    box = sandbox();
    const id = await reserve('run_e');
    releaseReservation(id, 'settled by the dispatch path');
    assert.deepEqual(sweepStrandedReservations([{ id: 'run_e', status: 'completed', reservationId: id }]), []);
    assert.equal(listReservations().find((r) => r.id === id)?.note, 'settled by the dispatch path');
  });

  /**
   * The invariant both halves of the fix exist to keep, asserted over every
   * status a run can end with rather than the handful above.
   */
  /**
   * The exact end state for every status, from both starting states.
   *
   * Asserting only that nothing stays `held` is far weaker than it looks:
   * releasing on `completed` alone satisfies it, while `checks-failed`,
   * `refused`, `unsupported-settings` and `attempts-exhausted` reservations sit
   * outstanding forever, consuming headroom that nothing will ever give back.
   * The expectations here are written from what the dispatch path does, not
   * from what the sweep happens to do.
   */
  it('settles every status the way the dispatch path would, from either active state', async () => {
    // The five outcomes the dispatch path releases on. Everything else ends a
    // local observation without establishing that remote work stopped.
    const expected: Record<string, 'released' | 'outstanding'> = {
      completed: 'released',
      'checks-failed': 'released',
      refused: 'released',
      'unsupported-settings': 'released',
      'attempts-exhausted': 'released',
      'awaiting-approval': 'outstanding',
      'ready-to-dispatch': 'outstanding',
      'quota-waiting': 'outstanding',
      'setup-blocked': 'outstanding',
      'remote-uncertain': 'outstanding',
      'native-unavailable': 'outstanding',
    };

    for (const startsOutstanding of [false, true]) {
      box?.cleanup();
      box = sandbox();
      const runs = [];
      for (const [i, status] of Object.keys(expected).entries()) {
        const id = await reserve(`run_${i}`);
        if (startsOutstanding) markOutstanding(id, 'remote state could not be confirmed');
        runs.push({ id: `run_${i}`, status, reservationId: id, expect: expected[status]! });
      }
      sweepStrandedReservations(runs.map(({ id, status, reservationId }) => ({ id, status, reservationId })));

      for (const run of runs) {
        const state = listReservations().find((r) => r.id === run.reservationId)?.state;
        assert.equal(
          state,
          run.expect,
          `${run.status} starting ${startsOutstanding ? 'outstanding' : 'held'} settled as ${state}, expected ${run.expect}`,
        );
      }
    }
  });
});

describe('the weekly ramp', () => {
  const NOW = new Date('2026-10-01T10:00:00Z');
  const BASE = { ...DEFAULT_POLICY, subscriptionId: SUB, fiveHourThresholdPercent: 60, weeklyThresholdPercent: 70, safetyMarginPercent: 5 };
  const RAMP = { ...BASE, weeklyRampHours: 24 };
  const hoursAhead = (h: number): string => new Date(NOW.getTime() + h * 3_600_000).toISOString();
  const weeklyReading = (used: number, resetsAt: string | undefined): UsageReading => ({
    subscriptionId: SUB, observedAt: new Date().toISOString(), source: 'test',
    windows: [
      { kind: 'five-hour', usedPercent: 0, windowDurationMins: 300, vendorLabel: 'primary', resetsAt: hoursAhead(3) },
      { kind: 'weekly', usedPercent: used, windowDurationMins: 10080, vendorLabel: 'secondary', ...(resetsAt ? { resetsAt } : {}) },
    ],
  });
  const weekly = async (hours: number, used = 0, over: Partial<AdmissionRequest> = {}) => {
    const d = await admit(req({ preview: true, now: NOW, readUsage: () => ({ ok: true, reading: weeklyReading(used, hoursAhead(hours)) }), ...over }));
    return { d, w: d.windows.find((v) => v.kind === 'weekly')!, f: d.windows.find((v) => v.kind === 'five-hour')! };
  };

  it('rises in a straight line from the base ceiling to 100% over the last 24 hours', async () => {
    box = sandbox();
    savePolicy(RAMP);
    const table: Array<[hours: number, ceiling: number]> = [[30, 70], [24, 70], [18, 77.5], [12, 85], [6, 92.5], [0, 100]];
    for (const [hours, ceiling] of table) {
      const { w } = await weekly(hours);
      assert.equal(w.thresholdPercent, ceiling, `${hours}h before the reset`);
      assert.equal(w.baseThresholdPercent, 70);
    }
  });

  it('leaves room at ceiling minus used, reserved and the margin', async () => {
    box = sandbox();
    savePolicy(RAMP);
    const { w } = await weekly(12, 40);
    assert.equal(w.availablePercent, 85 - 40 - 0 - 5);
    const atReset = await weekly(0, 40);
    assert.equal(atReset.w.availablePercent, 100 - 40 - 5);
  });

  it('admits work the base ceiling would refuse, once the ramp has lifted it', async () => {
    box = sandbox();
    savePolicy(RAMP);
    // 66% used, 5% margin, a 2% need: refused under 70, admitted under 92.5 six hours out.
    assert.equal((await weekly(30, 66)).d.admitted, false);
    assert.equal((await weekly(6, 66)).d.admitted, true);
  });

  it('keeps the five-hour ceiling at its threshold at every instant', async () => {
    box = sandbox();
    savePolicy(RAMP);
    for (const hours of [30, 12, 0]) assert.equal((await weekly(hours)).f.thresholdPercent, 60);
  });

  it('admits a policy with no ramp at its base at every instant', async () => {
    box = sandbox();
    savePolicy(BASE);
    for (const hours of [30, 12, 0]) {
      const { w } = await weekly(hours);
      assert.equal(w.thresholdPercent, 70);
      assert.equal(w.rampNote, undefined);
    }
    savePolicy({ ...RAMP, weeklyRampHours: 0 });
    assert.equal((await weekly(0)).w.thresholdPercent, 70, 'a ramp of 0 hours is no ramp');
  });

  it('applies no ramp when the reset time cannot be read, and says so', async () => {
    box = sandbox();
    savePolicy(RAMP);
    for (const resetsAt of [undefined, 'sometime next week']) {
      const d = await admit(req({ preview: true, now: NOW, readUsage: () => ({ ok: true, reading: weeklyReading(0, resetsAt) }) }));
      const w = d.windows.find((v) => v.kind === 'weekly')!;
      assert.equal(w.thresholdPercent, 70);
      assert.equal(w.hoursToReset, undefined);
      assert.match(w.rampNote ?? '', /24h ramp not applied: the reset time is unreadable/);
    }
  });

  it('names the ramp in a refusal, so an operator reads the ceiling that was in force', async () => {
    box = sandbox();
    savePolicy(RAMP);
    const { d } = await weekly(6, 94);
    assert.equal(d.admitted, false);
    assert.match(d.outcome?.summary ?? '', /weekly window: needs 2.0%.*threshold 92.5%, used 94%.*24h ramp lifts the ceiling from 70% to 92.5%: 6.0h to reset/);
  });

  it('reads Claude\'s own reset wording', async () => {
    box = sandbox();
    savePolicy(RAMP);
    const observedAt = new Date().toISOString();
    const text = 'Oct 1, 5pm (Europe/Athens)'; // 14:00Z: four hours after NOW
    const d = await admit(req({
      preview: true, now: NOW,
      readUsage: () => ({ ok: true, reading: { ...weeklyReading(0, undefined), observedAt, windows: [
        { kind: 'five-hour', usedPercent: 0, vendorLabel: 'Current session', resetsAt: 'Oct 1, 1pm (Europe/Athens)' },
        { kind: 'weekly', usedPercent: 0, vendorLabel: 'Current week (all models)', resetsAt: text },
      ] } }),
    }));
    const w = d.windows.find((v) => v.kind === 'weekly')!;
    // Read at the real clock's year, so only the hours-to-reset shape is asserted, not the instant.
    assert.equal(w.resetsAt, text);
    assert.ok(w.rampNote !== undefined);
  });
});

describe('two loops admitting against one subscription at the same moment', () => {
  /**
   * One process per loop, each asking for fifteen jobs one after another, as a loop
   * does, on the same state directory and at the same moment as the other. Every
   * call takes its own fresh reading.
   */
  function loopProcess(root: string, tag: string): Promise<number> {
    const admission = fileURLToPath(new URL('./admission.js', import.meta.url));
    const script = `
      const { admit } = await import(${JSON.stringify(admission)});
      // A real reading is a call to the vendor: it takes long enough for the other loop to arrive.
      const reading = async () => { await new Promise((r) => setTimeout(r, 15)); return { ok: true, reading: { subscriptionId: 'claude-max', observedAt: new Date().toISOString(), source: 'test', windows: [
        { kind: 'five-hour', usedPercent: 10, windowDurationMins: 300, vendorLabel: 'primary', resetsAt: '2026-09-09T01:00:00Z' },
        { kind: 'weekly', usedPercent: 10, windowDurationMins: 10080, vendorLabel: 'secondary', resetsAt: '2026-09-11T01:00:00Z' } ] } }; };
      const estimate = { fiveHourPercent: 2, weeklyPercent: 1, basis: 'comparable-history', uncertaintyPercent: 1, detail: 'test' };
      let admitted = 0;
      for (let i = 0; i < 15; i += 1) {
        const decision = await admit({ subscriptionId: 'claude-max', taskId: '${tag}-' + i, runId: '${tag}-run-' + i, estimate, readUsage: reading });
        if (decision.admitted) admitted += 1;
      }
      process.stdout.write(String(admitted));`;
    return new Promise((resolve, reject) => {
      const proc = spawn(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, AGENTSYS_STATE: root }, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      proc.stdout.on('data', (d: Buffer) => { out += d.toString('utf8'); });
      proc.stderr.on('data', (d: Buffer) => { err += d.toString('utf8'); });
      proc.on('close', (code) => (code === 0 ? resolve(Number(out)) : reject(new Error(`loop process ${tag} exited ${code}: ${err}`))));
    });
  }

  it('never admits more than the room left after reservations and the margin', async () => {
    box = sandbox();
    // 30 jobs are asked for. A job needs 3% of the five-hour window and 2% of the weekly free
    // to be admitted (the estimate plus 1 point of uncertainty), and once admitted holds the same:
    // a reservation keeps its uncertainty. With 10% used and a 5% margin, the five-hour window has
    // 60 - 10 - 5 = 45% to give and the weekly 40 - 10 - 5 = 25%. A job is admitted while
    // 3 <= 45 - 3n and 2 <= 25 - 2n for the n already held, so n runs from 0 to 11: exactly
    // twelve jobs fit.
    const [a, b] = await Promise.all([loopProcess(box.root, 'a'), loopProcess(box.root, 'b')]);
    assert.equal(a + b, 12);
    assert.equal(activeReservations(SUB).length, 12);
    assert.equal(new Set(activeReservations(SUB).map((r) => r.taskId)).size, 12, 'each reservation is for a different job');
  });

  it('waits for another loop that is admitting against the same subscription', async () => {
    box = sandbox();
    const store = fileURLToPath(new URL('./store.js', import.meta.url));
    // The other loop is inside its admission, holding the subscription's lock for half a second.
    const script = `
      const { withLockAsync } = await import(${JSON.stringify(store)});
      await withLockAsync('admission-claude-max', async () => {
        process.stdout.write('held\\n');
        await new Promise((r) => setTimeout(r, 500));
      });`;
    const other = spawn(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, AGENTSYS_STATE: box.root }, stdio: ['ignore', 'pipe', 'inherit'] });
    try {
      await new Promise<void>((resolve) => other.stdout.once('data', () => resolve()));
      const startedAt = Date.now();
      const decision = await admit(req());
      assert.equal(decision.admitted, true);
      assert.ok(Date.now() - startedAt >= 400, `admission went ahead while the other loop held the lock (${Date.now() - startedAt} ms)`);
    } finally {
      other.kill('SIGKILL');
    }
  });
});
