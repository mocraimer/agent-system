import { signedReviewMarker, signedFixMarker, signedAcceptedMarker } from '../loop/testkit.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { LOOP_SIGNATURE, renderAppliedMarker, renderFaultMarker, renderShapeState, SHAPE_QUESTIONS_MARKER, VERDICT_CLOSE_MARKER } from '../loop/markers.js';
import { NEEDS_HUMAN_LABEL } from '../loop/labels.js';
import { parseStoreConfig } from '../loop/policy.js';
import { fixtureStoreConfig, SHA } from '../loop/testkit.js';
import type { Board, BoardInput, RunInFlight } from './facts.js';
import { buildBoard, referencedNumbers } from './facts.js';
import { renderBoard } from './print.js';
import type { PullFact, SnapshotSource, StoreSnapshot } from './snapshot.js';
import { GhSnapshotSource, LastGoodSnapshot, toIssueFact, toPullFact } from './snapshot.js';
import {
  card, claim, comment, coordinator, issue, pass, proposal, pull, review, RULES, snapshot,
} from './testkit.js';
import {
  countVerdicts, currentVerdict, DERIVATION_RULES, derivationContext, renderVerdictCounts, tallyFindings, verdictsFor,
} from './verdicts.js';

const POLICY = parseStoreConfig(fixtureStoreConfig({ typeRows: ['| `type:bug` | 3 |', '| `type:chore` | 5 |'] }));

function board(snap: StoreSnapshot, over: Partial<BoardInput> = {}): Board {
  return buildBoard({ read: { snapshot: snap }, coordinator: coordinator(), rules: RULES, policy: POLICY, ...over });
}

const applied = (id: number) => comment(`${renderAppliedMarker({ comment: id, head: SHA('h') })}\n— ${LOOP_SIGNATURE}`);

const placed = (b: Board, ref: string) => {
  const item = b.items.find((i) => i.ref === ref);
  assert.ok(item, `${ref} is on the board`);
  return item;
};

/* ------------------------------------------------------------------ AC-1.1 */

describe('every open ticket and pull request lands in exactly one column for a stated reason', () => {
  it('lists each open issue and pull request once', () => {
    const b = board(snapshot({ issues: [issue(1), issue(2)], pulls: [pull(101)] }));
    assert.deepEqual(b.items.map((i) => i.ref), ['#1', '#2', 'PR #101']);
    const total = Object.values(b.counts).reduce((a, c) => a + c, 0);
    assert.equal(total, 3);
    for (const item of b.items) assert.notEqual(item.because.trim(), '', `${item.ref} states why it is where it is`);
  });

  it('carries recorded item dates without assigning an invented age to legacy items', () => {
    const b = board(snapshot({
      issues: [issue(1, { createdAt: '2026-09-20T00:00:00Z', updatedAt: '2026-09-21T00:00:00Z' }), issue(2)],
      pulls: [pull(101, { createdAt: '2026-09-19T00:00:00Z' })],
    }));
    assert.equal(placed(b, '#1').createdAt, '2026-09-20T00:00:00Z');
    assert.equal(placed(b, '#1').updatedAt, '2026-09-21T00:00:00Z');
    assert.equal(placed(b, 'PR #101').createdAt, '2026-09-19T00:00:00Z');
    assert.equal(placed(b, '#2').updatedAt, undefined);
  });

  it('keeps an operator-attested description repair in review until a newer same-head review', () => {
    const pr = pull(101, { body: 'Corrected description.', checks: 'pending' });
    const first = review(pr.headRefOid, 1);
    pr.comments = [first];
    const digest = createHash('sha256').update(pr.body!).digest('hex');
    const attested = card('card_attested-fix', { stage: 'fix', item: 'PR #101', workType: 'bug',
      attestedDelivery: { runId: 'run_attested-fix', kind: 'description', pr: 101, head: pr.headRefOid,
        bodyDigest: digest, reviewCommentAtAttestation: first.id, round: 1, by: 'operator', reason: 'I checked the worker output and PR body', at: '2026-09-18T11:00:00Z' } });
    const facts = { coordinator: coordinator({ scorecards: [attested] }) };
    const pending = placed(board(snapshot({ issues: [issue(1, { labels: ['type:chore'] })], pulls: [pr] }), facts), 'PR #101');
    assert.equal(pending.column, 'In review');
    assert.match(pending.because, /does not establish it covers the current description/);
    const laterCard = { ...attested, loop: { stage: 'fix', item: 'PR #101', workType: 'bug' },
      attestedDeliveries: [attested.loop!.attestedDelivery!] };
    assert.match(placed(board(snapshot({ issues: [issue(1, { labels: ['type:chore'] })], pulls: [pr] }),
      { coordinator: coordinator({ scorecards: [laterCard] }) }), 'PR #101').because, /does not establish it covers the current description/,
    'a later retry does not hide the earlier attested body repair');
    pr.comments.push(review(pr.headRefOid, 0));
    assert.match(placed(board(snapshot({ issues: [issue(1, { labels: ['type:chore'] })], pulls: [pr] }), facts), 'PR #101').because, /does not establish it covers the current description/,
      'a newer marker without body evidence cannot clear the attestation hold');
    pr.comments.push(comment(signedReviewMarker({ sha: pr.headRefOid, findings: 0, independent: true,
      reviewer: 'model·high', bodyDigest: digest })));
    const waiting = placed(board(snapshot({ issues: [issue(1, { labels: ['type:chore'] })], pulls: [pr] }), facts), 'PR #101');
    assert.equal(waiting.column, 'In review');
    assert.match(waiting.because, /checks pending/);
    assert.notEqual(waiting.action, 'merge');
    pr.checks = 'success';
    const ready = placed(board(snapshot({ issues: [issue(1, { labels: ['type:chore'] })], pulls: [pr] }), facts), 'PR #101');
    assert.equal(ready.column, 'Ready to merge');
    assert.equal(ready.action, 'merge');
  });

  it('a current proposal waits on `shaped`', () => {
    const body = 'the ticket';
    const item = placed(board(snapshot({ issues: [issue(1, { body, comments: [proposal(body)] })] })), '#1');
    assert.equal(item.column, 'Needs you');
    assert.equal(item.action, 'apply-shaped');
    assert.match(item.because, /proposal comment \d+ matches the current body/);
  });

  it('a stale or missing proposal is queued for the shape stage, not in play', () => {
    const stale = placed(board(snapshot({ issues: [issue(1, { body: 'new', comments: [proposal('old')] })] })), '#1');
    assert.equal(stale.column, 'not in play');
    assert.match(stale.because, /proposal stale/);
    assert.match(placed(board(snapshot({ issues: [issue(2)] })), '#2').because, /no proposal yet/);
  });

  it('a shaped ticket in an effort waits on `auto`, naming the label event', () => {
    const item = placed(board(snapshot({ issues: [issue(1, {
      labels: ['shaped', 'effort:e'], events: [{ type: 'labeled', label: 'shaped', actor: 'octocat', at: '2026-09-13T17:49:00Z' }],
    })] })), '#1');
    assert.equal(item.column, 'Needs you');
    assert.equal(item.action, 'apply-auto');
    assert.match(item.because, /labeled shaped by octocat 2026-09-13T17:49:00Z/);
  });

  it('a ticket waiting on a person\'s answer to the shape review is in Needs you', () => {
    const asked = { id: 7, author: 'octocat', createdAt: '2026-12-21T10:00:00Z', body: `${SHAPE_QUESTIONS_MARKER}\nQuestions` };
    const item = placed(board(snapshot({ issues: [issue(1, { labels: [NEEDS_HUMAN_LABEL], comments: [proposal('b'), asked] })] })), '#1');
    assert.equal(item.column, 'Needs you');
    assert.match(item.waitsFor ?? '', /answers to the shape review's questions/);
    assert.match(item.because, /questions in comment 7/);
    const forged = placed(board(snapshot({ issues: [issue(1, { labels: [NEEDS_HUMAN_LABEL], comments: [{ ...asked, author: 'stranger' }] })] })), '#1');
    assert.equal(forged.because, `carries ${NEEDS_HUMAN_LABEL}`, 'another account\'s copy is not where the questions are');
  });

  it('a current proposal still awaiting its shape review is queued, not waiting on a person', () => {
    const current = proposal('b');
    const header = current.body.split('\n\n')[0];
    const pending = { ...current, body: current.body.replace(header!, `${header}\n${renderShapeState({ state: 'pending', shaper: 'pi', attempts: 1, labels: [] })}`) };
    const item = placed(board(snapshot({ issues: [issue(1, { body: 'b', comments: [pending] })] })), '#1');
    assert.equal(item.column, 'not in play');
    assert.match(item.because, /awaits its shape review/);
  });

  it('a shaped ticket in no effort waits on a decision on `auto`, and a granted one is queued for the sweep', () => {
    const shaped = placed(board(snapshot({ issues: [issue(1, { labels: ['shaped'] })] })), '#1');
    assert.equal(shaped.column, 'Needs you');
    assert.match(shaped.waitsFor ?? '', /a decision on `auto`/);
    const granted = placed(board(snapshot({ issues: [issue(2, { labels: ['shaped', 'auto'] })] })), '#2');
    assert.equal(granted.column, 'not in play');
    assert.match(granted.because, /queued for the sweep/);
  });

  it('a granted ticket is queued for the sweep; tracking issues and questions are not in play', () => {
    const b = board(snapshot({ issues: [
      issue(1, { labels: ['shaped', 'auto', 'effort:e'] }), issue(2, { labels: ['effort', 'effort:e'] }), issue(3, { labels: ['question'] }),
    ] }));
    assert.equal(placed(b, '#1').column, 'not in play');
    assert.match(placed(b, '#1').because, /queued for the sweep/);
    assert.match(placed(b, '#2').because, /tracking issue/);
    assert.match(placed(b, '#3').because, /question ticket/);
  });

  it('escalations, human assignees and the loop\'s fault issues need the operator, each with its action', () => {
    const b = board(snapshot({ issues: [
      issue(1, { labels: ['escalated'] }), issue(2, { assignees: ['someone'] }), issue(3, { title: '[loop] sweep stalled', body: `${renderFaultMarker('a'.repeat(32))}\nfault`, author: 'octocat' }),
    ] }));
    assert.deepEqual([placed(b, '#1').action, placed(b, '#2').action, placed(b, '#3').action], ['answer-escalation', 'release-claim', 'dismiss-fault']);
    assert.ok(b.items.every((i) => i.column === 'Needs you'));
  });

  it('a run in flight or a claim puts a ticket in Working; a claim whose pull request merged waits on a close', () => {
    const b = board(snapshot({
      issues: [issue(1), issue(2, { comments: [claim()] }), issue(3, { comments: [claim()] })],
      referencedPulls: [pull(103, { headRefName: 'ticket/3', state: 'MERGED', mergedAt: '2026-09-13T20:00:00Z', mergedBy: 'octocat' })],
    }), { coordinator: coordinator({ runsInFlight: [{ runId: 'run_a', taskId: 'loop-sweep-1', runtime: 'claude-local', startedAt: 't' }] }) });
    assert.equal(placed(b, '#1').column, 'Working');
    assert.match(placed(b, '#1').because, /run run_a \(loop-sweep-1\) in flight/);
    assert.equal(placed(b, '#2').column, 'Working');
    assert.match(placed(b, '#2').because, /claimed by the loop/);
    assert.equal(placed(b, '#3').column, 'Needs you');
    assert.equal(placed(b, '#3').action, 'close-completed');
    assert.match(placed(b, '#3').because, /pull request #103 merged by octocat/);
  });

  it('a run whose dispatcher is gone puts its item in Needs you, never in Working', () => {
    const run = (taskId: string, over: Partial<RunInFlight> = {}): RunInFlight => ({ runId: 'run_a', taskId, runtime: 'pi-local', startedAt: 't', lost: true, ...over });
    const at = (runs: RunInFlight[], labels: string[] = []) => board(snapshot({
      issues: [issue(1, { comments: [claim()] })], pulls: [pull(101, { headRefName: 'ticket/9', labels })],
    }), { coordinator: coordinator({ runsInFlight: runs }) });
    const review = 'loop-review-pr101-abcdef12-t1';
    for (const labels of [[], ['loop:needs-human']]) {
      const item = placed(at([run(review)], labels), 'PR #101');
      assert.equal(item.column, 'Needs you');
      assert.match(item.because, /run run_a \(loop-review-pr101-abcdef12-t1\) on pi-local/);
    }
    assert.match(placed(at([run(review)]), 'PR #101').waitsFor ?? '', /agentsys resolve-pi/);
    assert.match(placed(at([run('loop-sweep-1', { runtime: 'claude-local' })]), '#1').waitsFor ?? '', /agentsys recover/);
    assert.equal(placed(at([run('loop-sweep-1')]), '#1').column, 'Needs you');
    const b = at([run(review)]);
    assert.equal(b.state.loop.running, 0, 'nothing is running');
    const started = (taskId: string): RunInFlight => ({ runId: 'run_b', taskId, runtime: 'pi-local', startedAt: 't' });
    const live = at([run(review), run('loop-sweep-1'), started('loop-review-pr101-abcdef12-t2'), started('loop-sweep-1')]);
    for (const ref of ['PR #101', '#1']) {
      assert.equal(placed(live, ref).column, 'Working', 'another run is on it');
      assert.match(placed(live, ref).because, /^run run_b /);
    }
  });

  it('an item already in Needs you names a lost run too, with the command that settles it', () => {
    const edited = issue(1, { labels: ['auto', 'effort:x'], comments: [claim()], renames: [], openedBy: 'outsider', openedByCollaborator: false,
      events: [{ type: 'labeled', label: 'auto', actor: 'maintainer', at: '2026-09-10T12:00:00Z' }], edits: [{ editor: 'outsider', at: '2026-09-10T13:00:00Z' }] });
    const item = placed(board(snapshot({ issues: [edited] }), { coordinator: coordinator({ runsInFlight: [{ runId: 'run_a', taskId: 'loop-sweep-1', runtime: 'pi-local', startedAt: 't', lost: true }] }) }), '#1');
    assert.equal(item.column, 'Needs you');
    assert.match(item.waitsFor ?? '', /^a new grant/);
    assert.match(item.because, /changed by outsider.*remove `auto` and apply it again.*run run_a .*the process that started it is gone.*agentsys resolve-pi/);
  });

  it('a claimed ticket with an open pull request defers to the pull request, so the work is listed once', () => {
    const b = board(snapshot({ issues: [issue(5, { comments: [claim()] })], pulls: [pull(105)] }));
    assert.equal(placed(b, '#5').column, 'not in play');
    assert.match(placed(b, '#5').because, /pull request #105 is on the board/);
  });

  it('a pull request with no review at its head, or with findings and rounds left, is in review', () => {
    const head = SHA('h');
    const b = board(snapshot({ pulls: [
      pull(101), pull(102, { headRefOid: head, comments: [review(SHA('older'), 0)] }), pull(103, { headRefOid: head, comments: [review(head, 2)] }),
    ] }));
    assert.match(placed(b, 'PR #101').because, /never reviewed/);
    assert.match(placed(b, 'PR #102').because, /review pending: the newest review is at/);
    assert.equal(placed(b, 'PR #103').column, 'In review');
    assert.match(placed(b, 'PR #103').because, /^2 findings, reviewed by the other family, at [0-9a-f]{8}; fix round 1 next$/);
  });

  it('a fix that waits for a new grant needs a person, on the pull request only, and one that waits for nothing does not', () => {
    const head = SHA('h');
    const on = (over: { ticket?: string[]; pr?: string[]; edits?: Array<{ editor: string; at: string }>; findings?: number } = {}) => board(snapshot({
      issues: [issue(3, { labels: over.ticket ?? ['auto', 'effort:x'], comments: [claim()], renames: [], openedBy: 'outsider', openedByCollaborator: false,
        events: [{ type: 'labeled', label: 'auto', actor: 'maintainer', at: '2026-09-10T12:00:00Z' }], edits: over.edits ?? [{ editor: 'outsider', at: '2026-09-10T13:00:00Z' }] })],
      pulls: [pull(103, { headRefName: 'ticket/3', headRefOid: head, comments: [review(head, over.findings ?? 2)], labels: over.pr ?? [] })],
    }), { policy: parseStoreConfig(fixtureStoreConfig({ defaultRung: 4, typeRows: ['| `type:bug` | 3 |'] })) });
    const held = placed(on(), 'PR #103');
    assert.equal(held.column, 'Needs you');
    assert.match(held.waitsFor ?? '', /^a new grant: `auto` does not cover ticket #3 as it is now/);
    assert.match(held.because, /^2 findings.*ticket #3: the body was changed by outsider at 2026-09-10T13:00:00Z.*remove `auto` and apply it again/);
    assert.equal(placed(on(), '#3').column, 'not in play', 'listed once');
    for (const [name, b] of [
      ['nothing changed', on({ edits: [] })],
      ['the ticket was never granted', on({ ticket: ['effort:x'] })],
      ['no fix runs for this type', on({ ticket: ['auto', 'type:bug'] })],
    ] as const) assert.equal(placed(b, 'PR #103').column, 'In review', name);
  });

  it('an `apply-comment` with nothing to carry out does not hide that the fix waits for a new grant', () => {
    const head = SHA('h');
    const on = (...comments: PullFact['comments']) => placed(board(snapshot({
      issues: [issue(3, { labels: ['auto', 'effort:x'], comments: [claim()], renames: [], openedBy: 'outsider', openedByCollaborator: false,
        events: [{ type: 'labeled', label: 'auto', actor: 'maintainer', at: '2026-09-10T12:00:00Z' }], edits: [{ editor: 'outsider', at: '2026-09-10T13:00:00Z' }] })],
      pulls: [pull(103, { headRefName: 'ticket/3', headRefOid: head, comments: [review(head, 2), ...comments], labels: ['apply-comment'] })],
    }), { policy: parseStoreConfig(fixtureStoreConfig({ defaultRung: 4 })) }), 'PR #103').column;
    const asked = comment('Please rename it.', undefined, 'maintainer');
    assert.equal(on(), 'Needs you');
    assert.equal(on(asked, applied(asked.id)), 'Needs you', 'already carried out');
    assert.equal(on(asked), 'In review');
  });

  it('says a ticket whose label a person took off is left alone, not queued for the shape stage', () => {
    const policy = parseStoreConfig(fixtureStoreConfig({ stageRows: ['| shape-review | pi-local | gpt-review | high | 0 | 1 |'], limitRows: ['| shape grants | shaped |'] }));
    const off = { events: [{ type: 'labeled' as const, label: 'auto', actor: 'octocat', at: '2026-09-10T12:00:00Z' }, { type: 'unlabeled' as const, label: 'auto', actor: 'octocat', at: '2026-09-10T13:00:00Z' }] };
    const because = (over: Parameters<typeof issue>[1], p = policy) => placed(board(snapshot({ issues: [issue(3, over)] }), { policy: p }), '#3').because;
    assert.match(because(off), /came off while the ticket said what it says now/);
    assert.match(because({ ...off, edits: [{ editor: 'octocat', at: '2026-09-10T14:00:00Z' }] }), /queued for the shape stage/);
    assert.match(because(off, parseStoreConfig(fixtureStoreConfig())), /queued for the shape stage/, 'where the loop labels nothing, it still drafts');
  });

  it('findings past the round cap, or a fix that pushed nothing, need a person', () => {
    const head = SHA('h');
    const rounds = [1, 2].map((r) => comment(signedFixMarker({ round: r, from: SHA(`r${r}`), to: SHA(`r${r + 1}`) })));
    const stuck = comment(signedFixMarker({ round: 1, from: head, to: head }));
    const b = board(snapshot({ pulls: [
      pull(101, { headRefOid: head, comments: [...rounds, review(head, 1)] }), pull(102, { headRefOid: head, comments: [review(head, 1), stuck] }),
    ] }));
    assert.equal(placed(b, 'PR #101').column, 'Needs you');
    assert.match(placed(b, 'PR #101').because, /2\/2 fix rounds/);
    assert.equal(placed(b, 'PR #102').column, 'Needs you');
    assert.match(placed(b, 'PR #102').because, /left the head/);
  });

  it('current-head accepted findings lead to the human merge decision, not an exhausted fix path', () => {
    const head = SHA('accepted');
    const comments = [review(head, 3), comment(signedFixMarker({ round: 2, from: head, to: head })), comment(signedAcceptedMarker(head))];
    const b = board(snapshot({
      issues: [issue(1, { labels: ['type:bug'] })],
      pulls: [pull(101, { headRefName: 'ticket/1', headRefOid: head, comments })],
    }));
    const item = placed(b, 'PR #101');
    assert.equal(item.column, 'Needs you');
    assert.equal(item.action, 'open');
    assert.match(item.waitsFor ?? '', /merge/);
    assert.match(item.because, /findings accepted/);
    assert.match(item.because, /3 findings/);
    assert.doesNotMatch(item.because, /clean|pushed nothing|fix round cap|0 findings/);

    const moved = placed(board(snapshot({ pulls: [pull(101, { headRefOid: SHA('new-head'), comments })] })), 'PR #101');
    assert.equal(moved.column, 'In review');
    assert.match(moved.because, /review pending/);
    assert.doesNotMatch(moved.because, /findings accepted/);
  });

  it('does not carry an unpinned accept-findings label to a new head', () => {
    const old = SHA('old');
    const head = SHA('new');
    const item = placed(board(snapshot({
      issues: [issue(1, { labels: ['type:chore'] })],
      pulls: [pull(101, { headRefName: 'ticket/1', headRefOid: head, comments: [review(head, 2), comment(signedAcceptedMarker(old))], labels: ['accept-findings'] })],
    })), 'PR #101');
    assert.equal(item.column, 'In review');
    assert.equal(item.action, undefined);
    assert.match(item.because, /acceptance instruction has not been pinned to this head/);
  });

  it('shows a pull request the loop did not open and has stopped reviewing as waiting on a person, until review-again is asked', () => {
    const head = SHA('outside-head');
    const stopped = pull(101, { headRefName: 'chore/outside', headRefOid: head, comments: [review(SHA('older'), 1)], labels: ['loop:needs-human'] });
    const item = placed(board(snapshot({ pulls: [stopped] })), 'PR #101');
    assert.equal(item.column, 'Needs you');
    assert.match(item.because, /carries loop:needs-human and no review at/);
    assert.match(item.because, /review-again/);

    const asked = pull(102, { headRefName: 'chore/outside', headRefOid: head, labels: ['loop:needs-human', 'review-again'] });
    const pending = placed(board(snapshot({ pulls: [asked] })), 'PR #102');
    assert.equal(pending.column, 'In review');
    assert.match(pending.because, /review-again is on it; the next pass restarts the review count/);
  });

  it('asks for a person where a review stands at the head but the loop says it cannot give the one still needed', () => {
    const head = SHA('head');
    const at = (n: number, independent: boolean, body: string, labels: string[]) => pull(n, {
      headRefName: `ticket/${n}`, headRefOid: head, body, labels, comments: [{ ...review(head, 0), body: signedReviewMarker({ sha: head, findings: 0, independent, reviewer: 'x', bodyDigest: createHash('sha256').update('the text').digest('hex') }) }],
    });
    const b = board(snapshot({ pulls: [
      at(101, false, 'the text', ['loop:needs-human']), at(102, true, 'edited', ['loop:needs-human']), at(103, false, 'the text', ['loop:blocked']), at(104, true, 'edited', ['loop:working']),
    ] }));
    assert.deepEqual([101, 102, 103, 104].map((n) => placed(b, `PR #${n}`).column), ['Needs you', 'Needs you', 'In review', 'In review']);
    assert.match(placed(b, 'PR #101').because, /^carries loop:needs-human; its status comment says why\..*waiting for an independent reviewer/);
  });

  it('asks for a person on a ticket pull request the loop cannot review, without offering review-again, and leaves a reviewed head where it was', () => {
    const head = SHA('ticket-head');
    const b = board(snapshot({
      issues: [issue(1, { labels: ['type:chore'] })],
      pulls: [
        pull(101, { headRefName: 'ticket/1', headRefOid: head, labels: ['loop:needs-human'] }),
        pull(102, { headRefName: 'chore/outside', headRefOid: head, comments: [review(head, 2)], labels: ['loop:needs-human'] }),
      ],
    }));
    assert.equal(placed(b, 'PR #101').column, 'Needs you');
    assert.match(placed(b, 'PR #101').because, /carries loop:needs-human; its status comment says why\. review pending: never reviewed/);
    assert.doesNotMatch(placed(b, 'PR #101').because, /review-again/, 'the loop refuses that label on its own pull request');
    assert.equal(placed(b, 'PR #102').column, 'Needs you');
    assert.match(placed(b, 'PR #102').waitsFor ?? '', /its author to fix the findings/);
  });

  it('acceptance does not waive an independent review or checks, nor a HUMAN hold', () => {
    const head = SHA('accepted');
    const accepted = comment(signedAcceptedMarker(head));
    const b = board(snapshot({
      issues: [issue(1, { labels: ['type:chore'] })],
      pulls: [
        pull(101, { headRefName: 'ticket/1', headRefOid: head, comments: [review(head, 2, false), accepted] }),
        pull(102, { headRefName: 'ticket/1', headRefOid: head, comments: [review(head, 2), accepted], checks: 'pending' }),
        pull(103, { headRefName: 'ticket/1', headRefOid: head, comments: [review(head, 2), accepted], labels: ['HUMAN'] }),
        pull(104, { headRefName: 'ticket/1', headRefOid: head, comments: [review(head, 2), accepted] }),
      ],
    }));
    assert.match(placed(b, 'PR #101').because, /independent reviewer/);
    assert.match(placed(b, 'PR #102').because, /checks pending/);
    assert.equal(placed(b, 'PR #103').action, 'open');
    assert.match(placed(b, 'PR #103').because, /HUMAN/);
    assert.equal(placed(b, 'PR #104').column, 'Ready to merge');
    assert.match(placed(b, 'PR #104').because, /findings accepted/);
  });

  it('failed checks need a person before anything else about the pull request', () => {
    const item = placed(board(snapshot({ pulls: [pull(101, { checks: 'failure' })] })), 'PR #101');
    assert.equal(item.column, 'Needs you');
    assert.match(item.because, /checks failed at/);
  });

  it('a clean, independent review at head with green checks is Ready to merge only where the stop-line reaches dev', () => {
    const head = SHA('h');
    const b = board(snapshot({
      issues: [issue(1, { labels: ['type:chore'] }), issue(2, { labels: ['type:bug'] })],
      pulls: [
        pull(101, { headRefName: 'ticket/1', headRefOid: head, comments: [review(head, 0)] }),
        pull(102, { headRefName: 'ticket/2', headRefOid: head, comments: [review(head, 0)] }),
        pull(103, { headRefName: 'feature/x', headRefOid: head, comments: [review(head, 0)] }),
        pull(104, { headRefName: 'ticket/1', headRefOid: head, comments: [review(head, 0, false)] }),
        pull(105, { headRefName: 'ticket/1', headRefOid: head, checks: 'pending', comments: [review(head, 0)] }),
      ],
    }));
    assert.equal(placed(b, 'PR #101').column, 'Ready to merge');
    assert.equal(placed(b, 'PR #101').action, 'merge');
    assert.match(placed(b, 'PR #101').because, /^0 findings, reviewed by the other family, at [0-9a-f]{8}; checks green, mergeable; stop-line 5 reaches dev$/);
    assert.equal(placed(b, 'PR #102').column, 'Needs you');
    assert.equal(placed(b, 'PR #102').action, 'open', 'below its stop-line the merge stage cannot merge it, so the console does not offer to');
    assert.match(placed(b, 'PR #102').because, /stop-line 3 stops below dev/);
    assert.match(placed(b, 'PR #103').because, /not a pull request the loop opened/);
    assert.match(placed(b, 'PR #104').because, /waiting for an independent reviewer/);
    assert.match(placed(b, 'PR #105').because, /checks pending/);
  });

  it('drafts and pull requests into main are not in play', () => {
    const b = board(snapshot({ pulls: [pull(101, { isDraft: true }), pull(102, { baseRefName: 'main', headRefName: 'dev' })] }));
    assert.match(placed(b, 'PR #101').because, /draft/);
    assert.match(placed(b, 'PR #102').because, /only a person merges it/);
  });

  it('names the system state from the last pass, with Nothing to do apart from Stalled and Breach', () => {
    const names = (['idle-empty', 'progress', 'stalled', 'breach'] as const).map((c) => board(snapshot(), { coordinator: coordinator({ lastPass: pass(c) }) }).state.name);
    assert.deepEqual(names, ['Nothing to do', 'Progress', 'Stalled', 'Breach']);
    assert.equal(board(snapshot()).state.name, 'No pass yet');
    const idle = board(snapshot(), { coordinator: coordinator({ lastPass: pass('idle-empty', "every stage's queue was empty") }) });
    assert.equal(idle.state.because, "every stage's queue was empty");
    assert.equal(idle.state.lastPass?.endedAt, '2026-09-18T11:05:00Z');
  });

  it('calls review work waiting, and a failed last-pass read blocked, not an all-clear', () => {
    const reviewQueue = board(snapshot({ pulls: [pull(101)] }), { coordinator: coordinator({ lastPass: pass('idle-empty') }) });
    assert.equal(reviewQueue.state.name, 'Waiting');
    assert.equal(reviewQueue.counts['In review'], 1);
    const blocked = board(snapshot(), { coordinator: coordinator({ lastPass: pass('blocked', 'workflow history unavailable') }) });
    assert.equal(blocked.state.name, 'Blocked');
    assert.equal(blocked.state.loop.status, 'blocked');
  });

  it('does not call an idle loop all-clear while the operator has decisions', () => {
    const issues = Array.from({ length: 47 }, (_, i) => issue(i + 1, { comments: [proposal(`body of ${i + 1}`)] }));
    const b = board(snapshot({ issues }), { coordinator: coordinator({ lastPass: pass('idle-empty', 'no runnable work') }) });
    assert.equal(b.counts['Needs you'], 47);
    assert.equal(b.state.name, 'Needs you');
    assert.match(b.state.because, /47/);
    assert.doesNotMatch(b.state.because, /all quiet|nothing to do/i);
  });

  it('does not turn a failed store read into an all-clear state', () => {
    const b = buildBoard({
      read: { snapshot: snapshot(), stale: { error: 'GitHub unavailable', failedAt: '2026-09-22T15:00:00Z' } },
      coordinator: coordinator({ lastPass: pass('idle-empty') }), rules: RULES, policy: POLICY,
    });
    assert.equal(b.state.name, 'Unknown');
    assert.match(b.state.because, /unavailable|stale|failed/i);
  });

  it('the printed board lists every item with the fact that placed it and the state line', () => {
    const text = renderBoard(board(snapshot({ issues: [issue(1, { labels: ['question'] })] }), { coordinator: coordinator({ lastPass: pass('idle-empty', 'queues empty') }) }));
    assert.match(text, /Nothing to do — last pass pass_fixture ended 2026-09-18T11:05:00Z \(idle-empty\)/);
    assert.match(text, /#1 {8}ticket 1\n {13}because: question ticket/);
  });
});

/* ------------------------------------------------------------------ AC-1.2 */

describe('derived verdicts name their event, one test per row of the table', () => {
  const shapeCard = card('card_loop-shape-1-aa', { stage: 'shape', item: '#1', workType: 'bug' }, { createdAt: '2026-09-10T09:00:00Z' });
  const verdictsOf = (cards: ReturnType<typeof card>[], snap: StoreSnapshot) => verdictsFor(cards, derivationContext(snap, RULES.SHAPE_MARKER));

  it('names every row the guide documents, and only those', () => {
    assert.deepEqual(DERIVATION_RULES.map((r) => r.id), ['merged', 'granted-unchanged', 'edited-before-grant', 'closed-not-planned', 'fix-replies']);
  });

  it('merged: the sweep and fix cards of a merged pull request are accepted, naming the merge', () => {
    const merged = pull(161, { headRefName: 'ticket/61', state: 'MERGED', mergedAt: '2026-09-13T20:01:30Z', mergedBy: 'octocat' });
    const cards = [
      card('card_loop-sweep-61', { stage: 'sweep', item: '#61', workType: 'bug', wrote: 'PR #161' }),
      card('card_loop-fix-pr161-aa', { stage: 'fix', item: 'PR #161', workType: 'bug' }),
      card('card_loop-review-pr161-aa', { stage: 'review', item: 'PR #161', workType: 'bug', head: SHA('x') }),
    ];
    const v = verdictsOf(cards, snapshot({ referencedPulls: [merged] }));
    assert.deepEqual(v.map((r) => [r.cardId, r.verdict, r.source]), [
      ['card_loop-sweep-61', 'accepted', 'derived'], ['card_loop-fix-pr161-aa', 'accepted', 'derived'],
    ]);
    const first = v[0]!;
    assert.ok(first.source === 'derived');
    assert.deepEqual(first.event, { type: 'merged', id: '#161', actor: 'octocat', at: '2026-09-13T20:01:30Z' });
    assert.equal(first.detail, 'merged #161 by octocat 2026-09-13T20:01Z');
  });

  it('granted-unchanged: `shaped` or `auto` after the proposal with no edit between is accepted', () => {
    const v = verdictsOf([shapeCard], snapshot({ issues: [issue(1, { events: [{ type: 'labeled', label: 'auto', actor: 'octocat', at: '2026-09-13T17:49:10Z' }] })] }));
    assert.equal(v.length, 1);
    assert.equal(v[0]!.verdict, 'accepted');
    assert.equal(v[0]!.detail, 'labeled auto by octocat 2026-09-13T17:49Z');
  });

  it('granted-unchanged: a label the shape stage applied itself is not a person accepting the proposal', () => {
    const proposal = { id: 5, author: 'octocat', createdAt: '2026-09-13T17:00:00Z', body: `<!-- shape -->\n${renderShapeState({ state: 'shaped', shaper: 'claude', attempts: 0, labels: ['shaped', 'auto'], reviewer: 'm·high', independent: true })}\n\nDraft` };
    const byLoop = [
      { type: 'labeled' as const, label: 'shaped', actor: 'automation', at: '2026-09-13T17:49:10Z' },
      { type: 'labeled' as const, label: 'auto', actor: 'automation', at: '2026-09-13T17:49:11Z' },
    ];
    assert.deepEqual(verdictsOf([shapeCard], snapshot({ issues: [issue(1, { comments: [proposal], events: byLoop })] })), []);
    assert.equal(verdictsOf([shapeCard], snapshot({ issues: [issue(1, { comments: [{ ...proposal, author: 'stranger' }], events: byLoop })] })).length, 1, 'another account\'s state line hides no grant');
    const again = [...byLoop, { type: 'unlabeled' as const, label: 'auto', actor: 'octocat', at: '2026-09-14T00:00:00Z' }, { type: 'labeled' as const, label: 'auto', actor: 'octocat', at: '2026-09-15T00:00:00Z' }];
    const v = verdictsOf([shapeCard], snapshot({ issues: [issue(1, { comments: [proposal], events: again })] }));
    assert.deepEqual(v.map((r) => [r.verdict, r.detail]), [['accepted', 'labeled auto by octocat 2026-09-15T00:00Z']], 'a person applying it again still counts');
  });

  it('edited-before-grant: an edit between the proposal and the grant is rework-needed', () => {
    const v = verdictsOf([shapeCard], snapshot({ issues: [issue(1, {
      events: [{ type: 'labeled', label: 'shaped', actor: 'octocat', at: '2026-09-12T00:00:00Z' }],
      edits: [{ at: '2026-09-11T00:00:00Z', editor: 'octocat' }],
    })] }));
    assert.deepEqual(v.map((r) => r.verdict), ['rework-needed']);
    assert.match(v[0]!.detail, /body edited between proposal and grant/);
    assert.ok(v[0]!.source === 'derived' && v[0]!.event.type === 'edited');
  });

  it('an edit before the proposal or after the grant does not count against it', () => {
    const v = verdictsOf([shapeCard], snapshot({ issues: [issue(1, {
      events: [{ type: 'labeled', label: 'shaped', actor: 'octocat', at: '2026-09-12T00:00:00Z' }],
      edits: [{ at: '2026-09-09T00:00:00Z', editor: 'a' }, { at: '2026-09-13T00:00:00Z', editor: 'b' }],
    })] }));
    assert.deepEqual(v.map((r) => r.verdict), ['accepted']);
  });

  it('closed-not-planned: closing as not planned, or `wontfix`, after the proposal is rejected', () => {
    const closed = verdictsOf([shapeCard], snapshot({ referencedIssues: [issue(1, { state: 'CLOSED', closes: [{ actor: 'octocat', at: '2026-09-14T00:00:00Z', reason: 'NOT_PLANNED' }] })] }));
    assert.deepEqual(closed.map((r) => [r.verdict, r.detail]), [['rejected', 'closed not planned by octocat 2026-09-14T00:00Z']]);
    const wontfix = verdictsOf([shapeCard], snapshot({ issues: [issue(1, { events: [{ type: 'labeled', label: 'wontfix', actor: 'octocat', at: '2026-09-14T00:00:00Z' }] })] }));
    assert.deepEqual(wontfix.map((r) => r.verdict), ['rejected']);
    const completed = verdictsOf([shapeCard], snapshot({ referencedIssues: [issue(1, { state: 'CLOSED', closes: [{ actor: 'm', at: '2026-09-14T00:00:00Z', reason: 'COMPLETED' }] })] }));
    assert.deepEqual(completed, [], 'closing as completed is not a rejection');
  });

  it('fix-replies: the fix stage\'s per-finding replies judge the review, keeping the tally', () => {
    const head = SHA('reviewed');
    const reply = (tags: string[]) => comment(`${tags.map((t, i) => `${i + 1}. [${t}] finding ${i + 1}`).join('\n')}\n\n${signedFixMarker({ round: 1, from: head, to: SHA('after') })}`);
    const reviewCard = card('card_loop-review-pr101-aa', { stage: 'review', item: 'PR #101', workType: 'bug', head });
    const cases: Array<[string[], string]> = [[['accepted', 'accepted'], 'accepted'], [['rejected'], 'rejected'], [['accepted', 'rejected', 'out-of-scope'], 'rework-needed']];
    for (const [tags, verdict] of cases) {
      const v = verdictsOf([reviewCard], snapshot({ pulls: [pull(101, { comments: [reply(tags)] })] }));
      assert.equal(v.length, 1);
      assert.equal(v[0]!.verdict, verdict, tags.join(','));
      assert.ok(v[0]!.source === 'derived' && v[0]!.findings !== undefined && v[0]!.event.type === 'fix-reply');
    }
    assert.deepEqual(tallyFindings('1. [accepted] a\n2. **[rejected]** b\n3. [out-of-scope] c\nprose [accepted]'), { accepted: 1, rejected: 1, outOfScope: 1 });
  });

  it('a fix reply for another head says nothing about this review', () => {
    const reviewCard = card('card_loop-review-pr101-aa', { stage: 'review', item: 'PR #101', workType: 'bug', head: SHA('mine') });
    const other = comment(`1. [rejected] x\n\n${signedFixMarker({ round: 1, from: SHA('other'), to: SHA('after') })}`);
    assert.deepEqual(verdictsOf([reviewCard], snapshot({ pulls: [pull(101, { comments: [other] })] })), []);
  });

  it('an explicit verdict supersedes the derived ones for its card, and they are kept', () => {
    const explicit = { ...shapeCard, feedback: { verdict: 'rejected' as const, by: 'octocat', reason: 'wrong scope', at: '2026-09-15T00:00:00Z' } };
    const v = verdictsOf([explicit], snapshot({ issues: [issue(1, { events: [{ type: 'labeled', label: 'shaped', actor: 'octocat', at: '2026-09-12T00:00:00Z' }] })] }));
    assert.deepEqual(v.map((r) => [r.source, r.verdict, r.superseded ?? false]), [['derived', 'accepted', true], ['explicit', 'rejected', false]]);
    assert.equal(currentVerdict(v, explicit.id)?.source, 'explicit');
    assert.equal(currentVerdict(v, explicit.id)?.verdict, 'rejected');
  });

  it('fixture feedback is never an explicit verdict', () => {
    const fixture = { ...shapeCard, feedback: { verdict: 'accepted' as const, by: 'x', reason: 'y', at: 't', isFixture: true } };
    assert.deepEqual(verdictsFor([fixture], undefined), []);
  });

  it('the print shows each derived verdict with its source and event, and marks a superseded one kept', () => {
    const explicit = { ...shapeCard, feedback: { verdict: 'rejected' as const, by: 'octocat', reason: 'wrong scope', at: '2026-09-15T00:00:00Z' } };
    const snap = snapshot({ issues: [issue(1, { events: [{ type: 'labeled', label: 'auto', actor: 'octocat', at: '2026-09-13T17:49:00Z' }] })] });
    const text = renderBoard(board(snap, { coordinator: coordinator({ scorecards: [explicit] }) }));
    assert.match(text, /card_loop-shape-1-aa {2}#1 shape: accepted {2}\[source: derived \(superseded, kept\)\] {2}labeled auto by octocat 2026-09-13T17:49Z/);
    assert.match(text, /card_loop-shape-1-aa {2}#1 shape: rejected {2}\[source: explicit \(current\)\] {2}rejected by octocat: wrong scope/);
  });
});

/* ------------------------------------------------------------------ INV-G6 */

describe('a derived verdict is never counted as an explicit one', () => {
  it('two derived and one explicit on the same scorecard count as derived: 2, explicit: 1, with the explicit one current', () => {
    const c = card('card_loop-shape-1-aa', { stage: 'shape', item: '#1', workType: 'bug' }, {
      createdAt: '2026-09-10T09:00:00Z',
      feedback: { verdict: 'accepted', by: 'octocat', reason: 'good shape', at: '2026-09-16T00:00:00Z' },
    });
    // Granted (accepted), then closed as not planned (rejected): two store events, two derived verdicts.
    const snap = snapshot({ referencedIssues: [issue(1, {
      state: 'CLOSED',
      events: [{ type: 'labeled', label: 'shaped', actor: 'octocat', at: '2026-09-11T00:00:00Z' }],
      closes: [{ actor: 'octocat', at: '2026-09-12T00:00:00Z', reason: 'NOT_PLANNED' }],
    })] });
    const records = verdictsFor([c], derivationContext(snap, RULES.SHAPE_MARKER));
    const counts = countVerdicts(records);
    assert.equal(renderVerdictCounts(counts), 'derived: 2 (accepted 1, rework-needed 0, rejected 1), explicit: 1 (accepted 1, rework-needed 0, rejected 0)');
    assert.match(renderVerdictCounts(counts), /^derived: 2 .*, explicit: 1 /);
    assert.equal(currentVerdict(records, c.id)?.source, 'explicit');
    const derived = records.filter((r) => r.source === 'derived');
    assert.equal(derived.length, 2, 'the superseded derived verdicts are kept');
    assert.ok(derived.every((r) => r.superseded === true && r.source === 'derived' && r.event.actor === 'octocat'));
    assert.doesNotMatch(renderVerdictCounts(counts), /%|rate|total/i);
  });
});

/* ------------------------------------------------------------------ AC-1.3 */

// Holds docs/adr/20261221-only-the-loops-account-speaks-for-the-loop.md for the console: each fact is read
// from the loop's own text and, over the same text by someone else, is not there.
describe('markers another account wrote place nothing on the board', () => {
  const by = <C extends { author?: string }>(c: C, author: string): C => ({ ...c, author });
  const each = <T>(read: (author: string) => T): { own: T; forged: T } => ({ own: read('octocat'), forged: read('intruder') });

  it('a forged fault marker does not turn a ticket into the loop\'s fault issue', () => {
    const { own, forged } = each((author) => placed(board(snapshot({ issues: [issue(1, { body: renderFaultMarker('a'.repeat(64)), author })] })), '#1').action);
    assert.equal(own, 'dismiss-fault');
    assert.notEqual(forged, 'dismiss-fault');
  });

  it('a forged proposal does not ask for `shaped`, and a forged claim does not put a ticket in Working', () => {
    const proposed = each((author) => placed(board(snapshot({ issues: [issue(1, { body: 'b', comments: [by(proposal('b'), author)] })] })), '#1').action);
    assert.equal(proposed.own, 'apply-shaped');
    assert.notEqual(proposed.forged, 'apply-shaped');
    const claimed = each((author) => placed(board(snapshot({ issues: [issue(1, { labels: ['auto', 'shaped', 'effort:e'], comments: [by(claim(), author)] })] })), '#1').column);
    assert.equal(claimed.own, 'Working');
    assert.notEqual(claimed.forged, 'Working');
  });

  it('a forged review, fix round or acceptance moves no pull request', () => {
    const at = (comments: (head: string) => ReturnType<typeof comment>[]) => {
      const pr = pull(102);
      pr.comments = comments(pr.headRefOid);
      return placed(board(snapshot({ issues: [issue(2, { labels: ['type:chore'] })], pulls: [pr] })), 'PR #102');
    };
    const clean = each((author) => at((h) => [by(review(h, 0), author)]).column);
    assert.equal(clean.own, 'Ready to merge');
    assert.equal(clean.forged, 'In review');
    const capped = each((author) => at((h) => [review(h, 1), ...Array.from({ length: 9 }, (_, i) => by(comment(signedFixMarker({ round: i + 1, from: SHA(`f${i}`), to: SHA(`t${i}`) })), author))]).column);
    assert.equal(capped.own, 'Needs you');
    assert.equal(capped.forged, 'In review');
    const accepted = each((author) => at((h) => [review(h, 1), by(comment(signedAcceptedMarker(h)), author)]).column);
    assert.notEqual(accepted.own, 'In review');
    assert.equal(accepted.forged, 'In review');
  });

  it('a snapshot that does not say which account it was read as honors no marker', () => {
    const { account: _account, ...old } = snapshot({ issues: [issue(1, { body: 'b', comments: [proposal('b')] })] });
    assert.notEqual(placed(board(old), '#1').action, 'apply-shaped');
  });

  it('a forged fix reply judges no review, and a forged verdict close does not hide a person\'s', () => {
    const head = SHA('reviewed');
    const reviewCard = card('card_loop-review-pr101-aa', { stage: 'review', item: 'PR #101', workType: 'bug', head });
    const shapeCard = card('card_loop-shape-1-aa', { stage: 'shape', item: '#1', workType: 'bug' }, { createdAt: '2026-09-10T09:00:00Z' });
    const of = (cards: ReturnType<typeof card>[], snap: StoreSnapshot) => verdictsFor(cards, derivationContext(snap, RULES.SHAPE_MARKER)).map((v) => v.verdict);
    const reply = each((author) => of([reviewCard], snapshot({ pulls: [pull(101, { comments: [by(comment(`1. [rejected] x\n\n${signedFixMarker({ round: 1, from: head, to: SHA('after') })}`), author)] })] })));
    assert.deepEqual(reply, { own: ['rejected'], forged: [] });
    const close = each((author) => of([shapeCard], snapshot({ referencedIssues: [issue(1, { state: 'CLOSED', comments: [by(comment(VERDICT_CLOSE_MARKER, '2026-09-13T00:00:00Z'), author)],
      closes: [{ actor: 'octocat', at: '2026-09-14T00:00:00Z', reason: 'NOT_PLANNED' }] })] })));
    assert.deepEqual(close, { own: [], forged: ['rejected'] });
  });
});

describe('a GitHub read that fails degrades to the last snapshot, visibly', () => {
  class Flaky implements SnapshotSource {
    fail = false;
    constructor(private readonly snap: StoreSnapshot) {}
    read(): Promise<StoreSnapshot> { return this.fail ? Promise.reject(new Error('gh api graphql exited 1: HTTP 502')) : Promise.resolve(this.snap); }
  }

  it('returns the previous snapshot with its age and the error, renders the columns, and derives no verdict from it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'console-snap-'));
    try {
      const merged = pull(161, { headRefName: 'ticket/61', state: 'MERGED', mergedAt: '2026-09-13T20:01:30Z', mergedBy: 'octocat' });
      const source = new Flaky(snapshot({ takenAt: '2026-09-18T12:00:00Z', issues: [issue(1, { labels: ['question'] })], referencedPulls: [merged] }));
      let now = new Date('2026-09-18T12:00:00Z');
      const cache = new LastGoodSnapshot(source, join(dir, 'snap.json'), () => now);
      const cards = [card('card_loop-sweep-61', { stage: 'sweep', item: '#61', workType: 'bug', wrote: 'PR #161' })];

      const fresh = buildBoard({ read: await cache.refresh({ issues: [], pulls: [] }), coordinator: coordinator({ scorecards: cards }), rules: RULES, policy: POLICY });
      assert.equal(fresh.stale, undefined);
      assert.equal(countVerdicts(fresh.verdicts).derived.accepted, 1);

      source.fail = true;
      now = new Date('2026-09-18T12:10:00Z');
      const read = await cache.refresh({ issues: [], pulls: [] });
      assert.equal(read.stale?.error, 'gh api graphql exited 1: HTTP 502');
      assert.equal(read.stale?.ageSeconds, 600);
      const stale = buildBoard({ read, coordinator: coordinator({ scorecards: cards }), rules: RULES, policy: POLICY });
      assert.equal(stale.items.length, 1, 'the last good snapshot still renders');
      assert.equal(stale.snapshotAt, '2026-09-18T12:00:00Z');
      assert.deepEqual(stale.verdicts, [], 'nothing is derived from a stale snapshot');
      assert.match(renderBoard(stale), /STALE: the latest GitHub read failed at 2026-09-18T12:10:00.000Z: gh api graphql exited 1: HTTP 502\n {2}Showing the last good snapshot, taken 2026-09-18T12:00:00Z \(600s old\)\. No verdict is derived from it\./);

      const none = await new LastGoodSnapshot(source, join(dir, 'missing.json')).refresh({ issues: [], pulls: [] });
      assert.equal(none.snapshot, undefined);
      assert.match(none.stale?.error ?? '', /HTTP 502/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('reading GitHub into facts', () => {
  it('drops a referenced number GitHub has no item for and reads the rest, rather than failing the whole read', async () => {
    const queries: string[] = [];
    const gql = (query: string): Promise<Record<string, unknown>> => {
      queries.push(query);
      if (query.includes('issues(states: OPEN')) return Promise.resolve({ repository: { issues: { pageInfo: { hasNextPage: false }, nodes: [] } } });
      if (query.includes('pullRequests(states: OPEN')) return Promise.resolve({ repository: { pullRequests: { pageInfo: { hasNextPage: false }, nodes: [] } } });
      // GitHub names only some of the missing numbers in one error.
      if (query.includes('p900:')) return Promise.reject(new Error('gh api graphql -f exited 1: gh: Could not resolve to a PullRequest with the number of 900.'));
      if (query.includes('p902:')) return Promise.reject(new Error('gh: Could not resolve to a PullRequest with the number of 902.'));
      return Promise.resolve({ repository: { p901: { number: 901, title: 'kept', state: 'MERGED', commits: { nodes: [] }, comments: { nodes: [] } } } });
    };
    const snap = await new GhSnapshotSource('o/r', gql).read({ issues: [], pulls: [900, 901, 902] });
    assert.deepEqual(snap.referencedPulls.map((p) => p.number), [901]);
    assert.equal(queries.filter((q) => q.includes('p901:')).length, 4, 'asked again until no missing number was left, then once for its full fields');
    await assert.rejects(new GhSnapshotSource('o/r', () => Promise.reject(new Error('HTTP 502'))).read({ issues: [], pulls: [] }), /HTTP 502/);
  });

  it('records the account it read as and who opened each issue, and neither where GitHub does not say', async () => {
    const read = (viewer: unknown) => new GhSnapshotSource('o/r', (query) => {
      if (query.includes('viewer')) return Promise.resolve({ viewer });
      if (query.includes('issues(states: OPEN')) return Promise.resolve({ repository: { issues: { pageInfo: { hasNextPage: false }, nodes: [{ number: 1, author: { login: 'x' } }] } } });
      return Promise.resolve({ repository: { pullRequests: { pageInfo: { hasNextPage: false }, nodes: [] } } });
    }).read({ issues: [], pulls: [] });
    const snap = await read({ login: 'octocat' });
    assert.equal(snap.account, 'octocat');
    assert.equal(snap.issues[0]!.author, 'x');
    assert.equal('account' in await read(null), false);
    assert.equal('author' in toIssueFact({ number: 1, author: null }), false);
  });

  it('reads who last edited a comment or an issue, so another account\'s edit of the loop\'s text is not the loop\'s', () => {
    const user = (login: string) => ({ __typename: 'User', login });
    const read = (over: object) => toIssueFact({ number: 1, comments: { nodes: [{ databaseId: 9, body: 'c', author: user('x'), createdAt: 'T', ...over }] } }).comments[0];
    assert.deepEqual(read({ lastEditedAt: null, editor: null }), { id: 9, body: 'c', author: 'x', createdAt: 'T' });
    assert.deepEqual(read({ lastEditedAt: 'T', editor: user('y') }), { id: 9, body: 'c', author: 'x', createdAt: 'T', editedBy: 'y' });
    assert.equal(read({ lastEditedAt: 'T', editor: null })?.editedBy, '');
    assert.equal(read({ author: { __typename: 'Bot', login: 'x' } })?.author, 'x[bot]', 'an app is not the account of the same name');
    assert.equal(toIssueFact({ number: 1, author: user('x') }).editedBy, undefined);
    assert.equal(toIssueFact({ number: 1, author: user('x'), lastEditedAt: 'T', editor: user('y') }).editedBy, 'y');
    assert.equal(toIssueFact({ number: 1, author: user('x'), lastEditedAt: 'T', editor: null }).editedBy, '');
  });

  it('maps the GraphQL issue and pull shapes, including label events, closes and body edits', () => {
    const i = toIssueFact({
      number: 7, title: 't', body: 'b', state: 'CLOSED',
      labels: { nodes: [{ name: 'shaped' }] }, assignees: { nodes: [{ login: 'a' }] },
      timelineItems: { nodes: [
        { __typename: 'LabeledEvent', createdAt: '2026-09-01T00:00:00Z', actor: { login: 'm' }, label: { name: 'shaped' } },
        { __typename: 'ClosedEvent', createdAt: '2026-09-02T00:00:00Z', actor: { login: 'm' }, stateReason: 'NOT_PLANNED' },
      ] },
      userContentEdits: { nodes: [{ editedAt: '2026-09-03T00:00:00Z', editor: { login: 'e' } }, { editedAt: '2026-09-01T00:00:00Z', editor: null }] },
      comments: { nodes: [{ databaseId: 9, body: 'c', author: { login: 'x' }, createdAt: 'T' }] },
    });
    assert.deepEqual(i.events, [{ type: 'labeled', label: 'shaped', actor: 'm', at: '2026-09-01T00:00:00Z' }]);
    assert.deepEqual(i.closes, [{ actor: 'm', at: '2026-09-02T00:00:00Z', reason: 'NOT_PLANNED' }]);
    assert.deepEqual(i.edits.map((e) => e.editor), ['ghost', 'e']);
    assert.deepEqual(i.comments, [{ id: 9, body: 'c', author: 'x', createdAt: 'T' }]);
    const p = toPullFact({
      number: 8, author: { __typename: 'User', login: 'x' }, title: 't', body: 'The exact current PR description.', headRefName: 'ticket/7', headRefOid: 'abc', baseRefName: 'dev', isDraft: false, state: 'MERGED',
      mergedAt: '2026-09-04T00:00:00Z', mergedBy: { login: 'm' }, mergeable: 'MERGEABLE',
      labels: { nodes: [{ name: 'HUMAN' }] },
      commits: { nodes: [{ commit: { message: 'm', statusCheckRollup: { state: 'FAILURE' } } }] }, comments: { nodes: [] },
    });
    assert.equal(p.checks, 'failure');
    assert.equal(p.author, 'x');
    assert.equal('author' in toPullFact({ number: 8, author: null }), false);
    assert.equal(p.body, 'The exact current PR description.');
    assert.equal(p.state, 'MERGED');
    assert.equal(p.mergedBy, 'm');
    assert.deepEqual(p.labels, ['HUMAN'], 'pull labels participate in the same hold rules as the loop');
  });

  it('names the closed items the loop\'s records point at, so their verdicts can be derived', () => {
    const cards = [
      card('card_a', { stage: 'sweep', item: '#61', workType: 'bug', wrote: 'PR #161' }),
      card('card_b', { stage: 'review', item: 'PR #170', workType: 'bug' }),
    ];
    const { loop: _loop, ...handDispatched } = card('card_c', { stage: 'shape', item: '#1', workType: 'bug' });
    cards.push(handDispatched);
    assert.deepEqual(referencedNumbers(cards), { issues: [61], pulls: [161, 170] });
  });
});

describe('a placement says in structured fields where the work is, what is asked and since when', () => {
  const event = (label: string, at: string) => ({ type: 'labeled' as const, label, actor: 'octocat', at });
  const fields = (b: Board, ref: string) => {
    const { station, ask, since, held } = placed(b, ref);
    return { station, ask, since, held };
  };

  it('dates each wait from the event that began it', () => {
    const head = SHA('head-101');
    const b = board(snapshot({
      issues: [
        issue(1, { comments: [proposal('body of 1', '2026-09-11T00:00:00Z')] }),
        issue(2, { labels: ['shaped', 'effort:x'], events: [event('shaped', '2026-09-12T00:00:00Z')] }),
        issue(3, { labels: ['escalated'], events: [event('escalated', '2026-09-13T00:00:00Z')] }),
        issue(4, { labels: ['HUMAN', 'shaped'], events: [event('HUMAN', '2026-09-14T00:00:00Z')] }),
      ],
      pulls: [pull(101, { headRefOid: head, comments: [review(head, 0)] })],
    }));
    assert.deepEqual(fields(b, '#1'), { station: 'shape', ask: 'approve', since: '2026-09-11T00:00:00Z', held: undefined });
    assert.deepEqual(fields(b, '#2'), { station: 'assess', ask: 'let-build', since: '2026-09-12T00:00:00Z', held: undefined });
    assert.deepEqual(fields(b, '#3'), { station: 'sweep', ask: 'answer', since: '2026-09-13T00:00:00Z', held: undefined });
    assert.deepEqual(fields(b, '#4'), { station: 'assess', ask: undefined, since: '2026-09-14T00:00:00Z', held: true });
    assert.equal(placed(b, 'PR #101').station, 'merge');
    assert.equal(placed(b, 'PR #101').since, '2026-09-10T10:00:00Z');
  });

  it('puts an escalation at the stage the scorecards say escalated', () => {
    const b = board(snapshot({ issues: [issue(3, { labels: ['escalated'] })] }),
      { coordinator: coordinator({ scorecards: [card('card_a', { stage: 'shape', item: '#3', workType: 'bug', escalated: true })] }) });
    assert.equal(placed(b, '#3').station, 'shape');
  });
});

describe('a placement carries the marks of its pull request and its own stop-line', () => {
  const head = SHA('h');
  const spent = comment(signedFixMarker({ round: 1, from: SHA('r1'), to: head }));

  it('gives the review, the fix rounds against the cap, and the checks as they were read', () => {
    const b = board(snapshot({
      issues: [issue(1, { labels: ['type:bug'] })],
      pulls: [pull(101, { headRefName: 'ticket/1', headRefOid: head, checks: 'pending', comments: [spent, review(head, 2)] })],
    }));
    assert.deepEqual(placed(b, 'PR #101').marks, { findings: 2, independent: true, reviewer: 'model·high', rounds: { used: 1, allowed: 2 }, checks: 'running' });
    assert.match(placed(b, 'PR #101').because, /^2 findings, reviewed by the other family/);
  });

  it('says nothing about a review that does not cover the head, or the description', () => {
    const b = board(snapshot({ pulls: [
      pull(101, { headRefOid: head, comments: [review(SHA('older'), 0)] }),
      pull(102, { headRefOid: head, body: 'changed since', comments: [review(head, 0)] }),
    ] }));
    for (const ref of ['PR #101', 'PR #102']) assert.deepEqual(placed(b, ref).marks, { rounds: { used: 0, allowed: 2 }, checks: 'passing' }, ref);
  });

  it('counts no rounds on a pull request the loop did not open and has not fixed', () => {
    const b = board(snapshot({ pulls: [pull(101, { headRefName: 'topic', headRefOid: head, comments: [review(head, 1, false)] })] }));
    assert.deepEqual(placed(b, 'PR #101').marks, { findings: 1, independent: false, reviewer: 'model·high', checks: 'passing' });
    assert.equal(placed(b, 'PR #101').stopAfter, 'review');
  });

  it('names the stage its own stop-line reaches, and none where the ticket or the line is unknown', () => {
    const b = board(snapshot({
      issues: [issue(1, { labels: ['type:bug'] }), issue(2, { labels: ['type:chore'] }), issue(3, { labels: ['effort'] })],
      pulls: [pull(101, { headRefName: 'ticket/1' }), pull(102, { headRefName: 'ticket/2' }), pull(109, { headRefName: 'ticket/9' }), pull(110, { isDraft: true })],
    }));
    const stop = (ref: string) => placed(b, ref).stopAfter;
    assert.deepEqual([stop('PR #101'), stop('PR #102')], [stop('#1'), stop('#2')]);
    assert.notEqual(stop('#1'), stop('#2'));
    assert.deepEqual([stop('#3'), stop('PR #109'), stop('PR #110')], [undefined, undefined, undefined]);
  });
});
