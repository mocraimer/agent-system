import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { situationsByPull, STATUS_BLOCKED, STATUS_SKIPPED, STATUS_NEEDS_HUMAN, STATUS_WORKING } from './labels.js';
import { parsePrStatus } from './markers.js';
import { causeOf, syncStatusComments } from './status-comment.js';
import { FakeStore, LOOP_ACCOUNT, loopBody, SHA } from './testkit.js';
import type { Decision, StageName, StagePlan } from './types.js';

const plan = (stage: StageName, items: Array<{ ref: string; decision: Decision }>): StagePlan =>
  ({ stage, rung: { name: 'clean', number: 4, reachedWhen: 'test', line: 'test' }, items, notes: [], faults: [] });

// The strings below are the ones the loop wrote for SmartCaptions#928 and other pull requests.
const NO_TIER = (pct: number, hours: number): string => `tier unavailable: claude-opus-5-5·xhigh on claude-local: weekly ${pct}% used under a 70% ceiling leaves 51% after this run's 3% bound, ${hours}h to reset`;
const REVIEW_LIMIT = 'review limit reached (3/3): the loop did not open this pull request and has run 3 reviews of it; left for a person — the review-again label allows 3 more';

const blocked = (reason: string): Decision => ({ kind: 'blocked', reason });
const needsHuman = (reason: string): Decision => ({ kind: 'skip', reason, owner: STATUS_NEEDS_HUMAN });

const AT = (minute: number): Date => new Date(Date.UTC(2026, 10, 6, 7, minute));

function setup(...numbers: number[]): FakeStore {
  const store = new FakeStore();
  for (const n of numbers) store.addPull({ number: n, headRefOid: SHA(`h${n}`) });
  return store;
}
const statusComments = (store: FakeStore, n: number) => (store.commentsBy.get(n) ?? []).filter((c) => parsePrStatus(loopBody(c.body)));

// These tests hold docs/adr/20261106-pull-request-status-is-one-editable-comment.md: one comment edited in
// place, silent after the first write, and only for a pull request that needs a person or is refused.
describe('which reason a pull request carries', () => {
  it('keeps the stage and reason of the decision that earned the label, first in plan order on a tie', () => {
    const found = situationsByPull([
      plan('review', [{ ref: 'PR #1', decision: blocked(NO_TIER(6, 160)) }, { ref: 'PR #2', decision: { kind: 'dispatch', detail: 'would review' } }]),
      plan('fix', [{ ref: 'PR #1', decision: needsHuman('round cap reached (3/3); left for a person') }, { ref: 'PR #2', decision: needsHuman('no progress: x') }]),
    ]);
    assert.equal(found.get(1)?.label, STATUS_BLOCKED, 'blocked outranks needs-human');
    assert.equal(found.get(1)?.stage, 'review');
    assert.match(found.get(1)!.reason, /^tier unavailable/);
    assert.equal(found.get(2)?.label, STATUS_WORKING);
  });
});

describe('the kind of reason', () => {
  it('names no model tier having room the same whatever the quota numbers say', () => {
    const a = causeOf({ label: STATUS_BLOCKED, stage: 'review', reason: NO_TIER(6, 161.5) });
    const b = causeOf({ label: STATUS_BLOCKED, stage: 'review', reason: NO_TIER(12, 159.8) });
    assert.equal(a.cause, 'no-tier');
    assert.deepEqual(a, b);
  });

  it('says what a person can do about a review limit, without the raw reason', () => {
    const c = causeOf({ label: STATUS_NEEDS_HUMAN, stage: 'review', reason: REVIEW_LIMIT });
    assert.equal(c.cause, 'review-limit');
    assert.match(c.next, /add the `review-again` label/);
    assert.doesNotMatch(`${c.why}${c.next}`, /3\/3/);
  });

  for (const [reason, cause] of [
    ['reviewed at head, not independent; no independent tier reachable (x)', 'no-independent-tier'],
    ['the review does not cover the current PR description; re-review before merge', 'stale-review'],
    ['stop-line 3 below this stage (4)', 'stop-line'],
    ['stop-line 3 < 5; current-head findings accepted, awaits a human merge', 'stop-line'],
    ['no progress: round 2 left the head at abc and the re-review still has findings=1; left for a person', 'no-progress'],
    ['round cap reached (3/3); left for a person', 'round-cap'],
    ['no authority for merge-dev: no grant', 'no-authority'],
    ['no review can start at abc1234 now: a used 2 of 2 permitted attempts; b: no authority on pi-local: Grant g has used 40 of 40 dispatches', 'review-held'],
  ] as const) {
    it(`recognises "${reason.slice(0, 40)}"`, () => {
      assert.equal(causeOf({ label: reason.startsWith('reviewed') || reason.startsWith('no authority') || reason.startsWith('no review can start') ? STATUS_BLOCKED : STATUS_NEEDS_HUMAN, stage: 'fix', reason }).cause, cause);
    });
  }

  it('recognises a failed release check', () => {
    assert.equal(causeOf({ label: STATUS_BLOCKED, stage: 'verify', reason: 'post-deploy checks for main abc, run 7 attempt 1 did not all pass; inspect the verification comment' }).cause, 'release-check');
  });

  it('falls back to a generic line whose key ignores numbers but not words', () => {
    const k = (reason: string) => causeOf({ label: STATUS_NEEDS_HUMAN, stage: 'merge', reason }).cause;
    assert.equal(k('waiting on 3 checks for 12 minutes'), k('waiting on 4 checks for 45 minutes'));
    assert.notEqual(k('waiting on 3 checks'), k('conflicts with the base'));
  });
});

describe('the status comment on a pull request', () => {
  it('is written once when a pull request is first blocked, and shows the answer in one look', async () => {
    const store = setup(928);
    const plans = [plan('review', [{ ref: 'PR #928', decision: blocked(NO_TIER(6, 161.5)) }])];
    await syncStatusComments(store, store.pulls, 'dev', plans, AT(11), 'pass_1', LOOP_ACCOUNT);
    const [c] = statusComments(store, 928);
    assert.equal(statusComments(store, 928).length, 1);
    const visible = c!.body.split('<details>')[0]!;
    assert.match(visible, /^\*\*Loop status: 🔴 blocked\*\* \(since 2026-11-06 07:11 UTC\)\n/);
    assert.match(visible, /\*\*Why:\*\* The review stage wanted to act, and no model tier could start/);
    assert.match(visible, /\*\*Next:\*\* The loop tries again on a later pass\. Nothing is needed from you\./);
    assert.ok(visible.trim().split('\n').length <= 10, 'the visible part fits about ten lines');
    assert.doesNotMatch(c!.body, /weekly 6% used|161\.5h|ceiling/, 'the raw admission string is not in the comment');
    assert.doesNotMatch(c!.body, /@/, 'it mentions nobody');
    assert.match(c!.body, /<details>\n<summary>Last changes<\/summary>\n\n- 2026-11-06 07:11 UTC: first seen → blocked \(review: no model tier has room\)/);
    assert.deepEqual(store.writes.map((w) => w.kind), ['comment'], 'one comment, and the pull request description is never written');
  });

  it('says who must act and how when a pull request needs a person at a review limit', async () => {
    const store = setup(7);
    await syncStatusComments(store, store.pulls, 'dev', [plan('review', [{ ref: 'PR #7', decision: needsHuman(REVIEW_LIMIT) }])], AT(0), 'p', LOOP_ACCOUNT);
    const body = statusComments(store, 7)[0]!.body;
    assert.match(body, /Loop status: 🟡 needs a person/);
    assert.match(body, /\*\*Next:\*\* Needs you: add the `review-again` label to allow more reviews, or review it yourself\./);
  });

  it('gives a pull request that was only ever working or skipped no comment, and a no-opinion one none either', async () => {
    const store = setup(1, 2, 3);
    const plans = [plan('review', [
      { ref: 'PR #1', decision: { kind: 'dispatch', detail: 'would review' } },
      { ref: 'PR #2', decision: { kind: 'skip', reason: 'carries HUMAN — not store-defined, left for the operator', owner: STATUS_SKIPPED } },
    ])];
    await syncStatusComments(store, store.pulls, 'dev', plans, AT(0), 'p', LOOP_ACCOUNT);
    assert.deepEqual(store.writes, []);
  });

  it('writes nothing for a pull request against another base', async () => {
    const store = new FakeStore();
    store.addPull({ number: 4, headRefOid: SHA('x'), baseRefName: 'main' });
    await syncStatusComments(store, store.pulls, 'dev', [plan('review', [{ ref: 'PR #4', decision: blocked('tier unavailable: x') }])], AT(0), 'p', LOOP_ACCOUNT);
    assert.deepEqual(store.writes, []);
  });

  it('leaves the comment alone when only the numbers moved, and keeps one comment', async () => {
    const store = setup(928);
    const at = (pct: number, hours: number, minute: number) =>
      syncStatusComments(store, store.pulls, 'dev', [plan('review', [{ ref: 'PR #928', decision: blocked(NO_TIER(pct, hours)) }])], AT(minute), `pass_${minute}`, LOOP_ACCOUNT);
    await at(6, 161.5, 0);
    await at(12, 159.8, 15);
    await at(13, 150, 30);
    assert.deepEqual(store.writes.map((w) => w.kind), ['comment'], 'one create and no edits');
    assert.equal(statusComments(store, 928).length, 1);
  });

  it('edits the same comment when the label, the stage or the kind of reason changes', async () => {
    const store = setup(928);
    const run = (stage: StageName, d: Decision, minute: number) =>
      syncStatusComments(store, store.pulls, 'dev', [plan(stage, [{ ref: 'PR #928', decision: d }])], AT(minute), `pass_${minute}`, LOOP_ACCOUNT);
    await run('review', blocked(NO_TIER(6, 160)), 0);
    await run('review', needsHuman(REVIEW_LIMIT), 15);       // label and cause change
    await run('fix', needsHuman('round cap reached (3/3); left for a person'), 30); // stage and cause change
    await run('fix', { kind: 'dispatch', detail: 'would fix' }, 45);               // back to working
    assert.deepEqual(store.writes.map((w) => w.kind), ['comment', 'update-comment', 'update-comment', 'update-comment']);
    assert.equal(statusComments(store, 928).length, 1, 'still one comment');
    const body = statusComments(store, 928)[0]!.body;
    assert.match(body, /Loop status: 🔵 working/, 'never contradicts the label');
    assert.match(body, /\*\*Next:\*\* Nothing is needed from you\./);
    const lines = body.split('\n').filter((l) => l.startsWith('- 2026'));
    assert.deepEqual(lines.map((l) => l.replace(/^- \S+ \S+ UTC: /, '')), [
      'needs-human → working (fix: the loop is working on it)',
      'needs-human → needs-human (fix: fix rounds used up)',
      'blocked → needs-human (review: review limit reached)',
      'first seen → blocked (review: no model tier has room)',
    ]);
  });

  it('keeps only the last five changes', async () => {
    const store = setup(1);
    for (let i = 0; i < 8; i++) {
      const d: Decision = i % 2 === 0 ? blocked(NO_TIER(1, 1)) : needsHuman(REVIEW_LIMIT);
      await syncStatusComments(store, store.pulls, 'dev', [plan('review', [{ ref: 'PR #1', decision: d }])], AT(i), `p${i}`, LOOP_ACCOUNT);
    }
    const parsed = parsePrStatus(loopBody(statusComments(store, 1)[0]!.body))!;
    assert.deepEqual(parsed.changes.map((c) => c.at), [3, 4, 5, 6, 7].map((m) => AT(m).toISOString()), 'the five newest, not the first five');
    assert.equal(statusComments(store, 1)[0]!.body.split('\n').filter((l) => l.startsWith('- 2026')).length, 5);
  });

  it('explains a pull request that was already blocked and had no comment, and updates one that left the state', async () => {
    const store = new FakeStore();
    store.addPull({ number: 928, headRefOid: SHA('a'), labels: [STATUS_BLOCKED] });
    const blockedPlan = [plan('review', [{ ref: 'PR #928', decision: blocked(NO_TIER(6, 160)) }])];
    await syncStatusComments(store, store.pulls, 'dev', blockedPlan, AT(0), 'p', LOOP_ACCOUNT);
    assert.equal(statusComments(store, 928).length, 1, 'a PR already blocked before the rollout is explained');
    await syncStatusComments(store, store.pulls, 'dev', [plan('review', [{ ref: 'PR #928', decision: { kind: 'skip', reason: 'draft', owner: STATUS_SKIPPED } }])], AT(15), 'p2', LOOP_ACCOUNT);
    assert.match(statusComments(store, 928)[0]!.body, /Loop status: ⚪ skipped/);
    // no stage speaks for it at all
    await syncStatusComments(store, store.pulls, 'dev', [plan('fix', [])], AT(30), 'p3', LOOP_ACCOUNT);
    assert.match(statusComments(store, 928)[0]!.body, /No stage had a plan for this pull request/);
  });

  it('edits the newest when two status comments somehow exist', async () => {
    const store = setup(1);
    const plans = (d: Decision) => [plan('review', [{ ref: 'PR #1', decision: d }])];
    await syncStatusComments(store, store.pulls, 'dev', plans(blocked(NO_TIER(1, 1))), AT(0), 'p', LOOP_ACCOUNT);
    const dup = store.addComment(1, statusComments(store, 1)[0]!.body, 'operator');
    await syncStatusComments(store, store.pulls, 'dev', plans(needsHuman(REVIEW_LIMIT)), AT(15), 'p2', LOOP_ACCOUNT);
    const edited = store.writes.find((w) => w.kind === 'update-comment');
    assert.equal(edited?.target, dup.id);
  });

  it('is skipped by the checks that tell the loop\'s comments from a person\'s', async () => {
    const { writtenByLoop } = await import('./markers.js');
    const store = setup(1);
    await syncStatusComments(store, store.pulls, 'dev', [plan('review', [{ ref: 'PR #1', decision: blocked(NO_TIER(1, 1)) }])], AT(0), 'p', LOOP_ACCOUNT);
    assert.equal(writtenByLoop({ body: statusComments(store, 1)[0]!.body, author: 'operator' }, LOOP_ACCOUNT), true);
  });

  it('does not mistake a quote-reply of the comment for the comment', async () => {
    const store = setup(1);
    const plans = (d: Decision) => [plan('review', [{ ref: 'PR #1', decision: d }])];
    await syncStatusComments(store, store.pulls, 'dev', plans(blocked(NO_TIER(1, 1))), AT(0), 'p', LOOP_ACCOUNT);
    const original = statusComments(store, 1)[0]!;
    const reply = store.addComment(1, `${original.body.split('\n').map((l) => `> ${l}`).join('\n')}\n\nWhy is this blocked on quota?`, 'a-person');
    await syncStatusComments(store, store.pulls, 'dev', plans(needsHuman(REVIEW_LIMIT)), AT(15), 'p2', LOOP_ACCOUNT);
    assert.equal(store.writes.find((w) => w.kind === 'update-comment')?.target, original.id);
    assert.match(reply.body, /Why is this blocked on quota\?/, 'the person\'s reply is untouched');
  });

  it('says a person must act when the reason is authority or a runtime that is not ready, not that the loop will retry', () => {
    for (const reason of ['tier unavailable: pi-local: no authority on pi-local: no grant', 'tier unavailable: claude-local not ready: Claude is not signed in']) {
      const c = causeOf({ label: STATUS_BLOCKED, stage: 'review', reason });
      assert.equal(c.cause, 'no-authority');
      assert.match(c.next, /^Needs you:/);
    }
  });

  it('carries on with the other pull requests when one cannot be written', async () => {
    class Hostile extends FakeStore {
      override createComment(n: number, body: string): Promise<number> { return n === 1 ? Promise.reject(new Error('HTTP 403')) : super.createComment(n, body); }
    }
    const store = new Hostile();
    store.addPull({ number: 1, headRefOid: SHA('a') });
    store.addPull({ number: 2, headRefOid: SHA('b') });
    const plans = [plan('review', [{ ref: 'PR #1', decision: blocked('tier unavailable: x') }, { ref: 'PR #2', decision: blocked('tier unavailable: x') }])];
    const lines = await syncStatusComments(store, store.pulls, 'dev', plans, AT(0), 'p', LOOP_ACCOUNT);
    assert.ok(lines.some((l) => /PR #1 not written: HTTP 403/.test(l)));
    assert.equal(statusComments(store, 2).length, 1);
  });
});
