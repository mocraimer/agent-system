import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { DispatchCommandResult, DispatchTaskInput } from '../commands.js';
import { buildBoard } from '../console/facts.js';
import { claim, comment as consoleComment, coordinator, issue, pull, review, RULES, snapshot } from '../console/testkit.js';
import { writeFloor } from '../core/floor.js';
import { sandbox } from '../core/testkit.js';
import type { Sandbox } from '../core/testkit.js';
import { ticketOf } from './context.js';
import { APPLY_COMMENT_LABEL, REVIEW_AGAIN_LABEL } from './labels.js';
import { renderReviewAgainMarker, ticketsNamedBy } from './markers.js';
import { runPass } from './pass.js';
import type { PassDeps } from './pass.js';
import { parseStoreConfig } from './policy.js';
import {
  commitAt, completed, FakeCommands, FakeRepo, FakeStore, FIXTURE_FLOOR, fixtureRules, fixtureStoreConfig, outputFileIn, runToken, SHA, signedReviewMarker,
} from './testkit.js';
import type { StageName } from './types.js';

/**
 * Anyone can open a pull request from a fork whose branch is called `ticket/20`. It is an outside
 * pull request: the loop does not fix or merge it, does not take ticket 20's labels for it, and does
 * not count ticket 20 as worked because of it.
 *
 * Holds the decision in docs/adr/20261221-only-the-loops-account-speaks-for-the-loop.md.
 */

let box: Sandbox;
beforeEach(() => { box = sandbox(); writeFloor(FIXTURE_FLOOR); });
afterEach(() => box.cleanup());

const digest = (body: string): string => createHash('sha256').update(body).digest('hex');
const DEV = { defaultRung: 4, typeRows: ['| `type:bug` | 5 |'] };

/** A run that answers with one finding where it is asked for a review, and with `said` anywhere else. */
const saying = (answer: string) => (input: DispatchTaskInput): DispatchCommandResult => {
  const reviewed = /REVIEW_RESULT head=([0-9a-f]+)/i.exec(input.prompt)?.[1];
  const said = reviewed ? `cycle\n\nREVIEW_RESULT head=${reviewed} findings=1 run=${runToken(input.prompt)}` : answer;
  const path = outputFileIn(input.prompt);
  if (path) writeFileSync(path, said, 'utf8');
  const evidenceDir = join(box.root, 'evidence', input.taskId);
  mkdirSync(evidenceDir, { recursive: true });
  writeFileSync(join(evidenceDir, 'claude-local-stdout.json'), JSON.stringify({ result: said }));
  const result = completed(input);
  return { ...result, run: { ...result.run!, evidenceDir } };
};

type World = PassDeps & { store: FakeStore; commands: FakeCommands; repo: FakeRepo };
/** A granted bug ticket #20 whose stop-line reaches the merge stage, and a pull request from a branch called `ticket/20`. */
function world(pr: { sameRepo: boolean; findings?: number; labels?: string[] } | undefined): World {
  const store = new FakeStore();
  const head = SHA('head-20');
  store.addIssue({ number: 1, labels: ['effort', 'effort:home'] });
  store.addIssue({ number: 20, labels: ['type:bug', 'auto', 'shaped', 'effort:home'] });
  if (pr) {
    store.addPull({ number: 40, headRefName: 'ticket/20', sameRepo: pr.sameRepo, headRefOid: head, author: 'intruder', labels: pr.labels ?? [] });
    if (pr.findings !== undefined) store.addComment(40, signedReviewMarker({ sha: head, findings: pr.findings, independent: true, reviewer: 'x', bodyDigest: digest('') }));
  }
  return { store, commands: new FakeCommands(saying('## check-pr: PASS\n\nPR #40 is mergeable.')), repo: new FakeRepo(fixtureStoreConfig(DEV), { 'origin/ticket/20': head }), rules: fixtureRules() };
}
const pass = (d: World, ...stages: StageName[]) => runPass(d, { dryRun: false, ...(stages.length > 0 ? { stages } : {}) });

describe('a fork\'s pull request from a branch named after a ticket', () => {
  it('names no ticket, and neither does one GitHub did not say about', () => {
    const pr = { headRefName: 'ticket/20', body: 'Fixes #21' };
    assert.equal(ticketOf({ ...pr, sameRepo: true }), 20);
    assert.equal(ticketOf({ ...pr, sameRepo: false }), undefined);
    assert.equal(ticketOf(pr), undefined);
    assert.deepEqual(ticketsNamedBy({ ...pr, sameRepo: true }), [20, 21]);
    assert.deepEqual(ticketsNamedBy({ ...pr, sameRepo: false }), [21], 'a person who merges it still closes what its description says');
  });

  it('is never merged by the loop, with a genuine clean review and a stop-line that allows it', async () => {
    const own = world({ sameRepo: true, findings: 0 });
    await pass(own, 'merge');
    assert.deepEqual(own.store.merges.map((m) => m.number), [40], 'the same pull request from the repository\'s own branch merges');
    const fork = world({ sameRepo: false, findings: 0 });
    const report = await pass(fork);
    assert.deepEqual(fork.store.merges, []);
    assert.equal(fork.commands.dispatched.some((i) => i.workClass === 'loop-merge'), false, 'not even the check before a merge runs');
    assert.match(report.stages.find((s) => s.stage === 'merge')!.items.find((i) => i.ref === 'PR #40')!.reason, /not a pull request the loop opened — a person merges it/);
  });

  it('does not hold the ticket in the sweep, open or merged', async () => {
    const sweeps = async (d: World) => { await pass(d, 'sweep'); return d.commands.dispatched.length; };
    assert.equal(await sweeps(world({ sameRepo: true })), 0, 'the loop\'s own open pull request does');
    assert.equal(await sweeps(world({ sameRepo: false })), 1);
    const claimed = world({ sameRepo: false });
    claimed.store.addComment(20, '<!-- fixture-claim -->\nClaimed by: fixture-loop');
    assert.equal(await sweeps(claimed), 1, 'an interrupted attempt is still recovered');
    const merged = (sameRepo: boolean): World => {
      const d = world(undefined);
      d.store.closedPulls.push({ number: 41, title: 't', headRefName: 'ticket/20', sameRepo, headRefOid: SHA('m'), baseRefName: 'dev', isDraft: false, body: '', author: 'intruder', labels: [], state: 'MERGED', mergedAt: '2026-09-20T10:00:00Z' });
      return d;
    };
    assert.equal(await sweeps(merged(true)), 0);
    assert.equal(await sweeps(merged(false)), 1, 'a merged typo fix from a fork did not do the ticket');
    const closes = merged(false);
    await pass(closes, 'close');
    assert.equal(closes.store.writes.some((w) => w.kind === 'close'), false);
  });

  it('gets no fix run, for its findings or for an apply-comment label', async () => {
    const fork = world({ sameRepo: false, findings: 2 });
    await pass(fork, 'fix');
    assert.equal(fork.commands.dispatched.length, 0);
    const asked = world({ sameRepo: false, findings: 2, labels: [APPLY_COMMENT_LABEL] });
    asked.store.setLabelActor(40, APPLY_COMMENT_LABEL, 'intruder');
    asked.store.addComment(40, 'rename the flag', 'intruder');
    await pass(asked, 'fix');
    assert.equal(asked.commands.dispatched.length, 0, 'the loop pushes to this repository\'s branches, and that branch is not one');
    const answer = asked.store.writes.find((w) => w.kind === 'comment')!.body!;
    assert.match(answer, /branch is in a fork/);
    assert.deepEqual(asked.store.pulls[0]!.labels.includes(APPLY_COMMENT_LABEL), false, 'and the label is taken back, since that will not change');
  });

  it('is reviewed within the outside limit and quiet period, and review-again restarts its count', async () => {
    let now = Date.parse('2026-10-01T00:00:00Z');
    const d = world({ sameRepo: false });
    d.now = () => new Date(now);
    for (let i = 0; i < 6; i++) {
      const head = SHA(`o-${i}`);
      d.store.pulls[0]!.headRefOid = head;
      d.store.commitsBy.set(40, [commitAt(head, new Date(now).toISOString())]);
      const before = d.commands.ran.length;
      await pass(d, 'review');
      assert.equal(d.commands.ran.length, before, 'a commit made now is not reviewed yet');
      now += 31 * 60_000;
      await pass(d, 'review');
    }
    assert.equal(d.commands.ran.length, 3);
    assert.equal(d.store.writes.filter((w) => w.kind === 'comment' && w.target === 40 && w.body!.startsWith('**Review of')).length, 3, 'each review is recorded');
    d.store.pulls[0]!.labels = [REVIEW_AGAIN_LABEL];
    await pass(d, 'review');
    assert.ok(d.store.writes.some((w) => w.body?.includes(renderReviewAgainMarker({ head: SHA('o-5'), counted: 3 }))));
    assert.equal(d.commands.ran.length, 4);
  });

  it('takes nothing from the ticket on the console\'s board, and the ticket nothing from it', () => {
    const policy = parseStoreConfig(fixtureStoreConfig(DEV), 'fixture');
    const board = (sameRepo: boolean | undefined) => {
      const { sameRepo: _, ...bare } = pull(102, { headRefName: 'ticket/2' });
      const pr = { ...bare, ...(sameRepo === undefined ? {} : { sameRepo }), comments: [review(bare.headRefOid, 0)] };
      const items = buildBoard({ read: { snapshot: snapshot({ issues: [issue(2, { labels: ['type:bug', 'auto', 'effort:home'], comments: [claim(), consoleComment('hi')] })], pulls: [pr] }) },
        coordinator: coordinator(), rules: RULES, policy }).items;
      return { pull: items.find((i) => i.ref === 'PR #102')!, ticket: items.find((i) => i.ref === '#2')! };
    };
    assert.equal(board(true).pull.column, 'Ready to merge');
    assert.match(board(true).ticket.because, /its pull request #102 is on the board/);
    for (const said of [false, undefined]) {
      const { pull: pr, ticket } = board(said);
      assert.deepEqual([pr.column, pr.action], ['Needs you', 'open'], 'the console offers no merge');
      assert.match(pr.because, /not a pull request the loop opened/);
      assert.doesNotMatch(ticket.because, /#102/);
    }
  });
});
