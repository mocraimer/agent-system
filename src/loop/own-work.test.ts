import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { DispatchCommandResult, DispatchTaskInput } from '../commands.js';
import { buildBoard } from '../console/facts.js';
import { coordinator, issue, pull, RULES, snapshot } from '../console/testkit.js';
import { writeFloor } from '../core/floor.js';
import { sandbox } from '../core/testkit.js';
import type { Sandbox } from '../core/testkit.js';
import { ACCEPT_FINDINGS_LABEL, APPLY_COMMENT_LABEL, REVIEW_AGAIN_LABEL } from './labels.js';
import { openedByAccount, ownWorkOnly, ownWorkRule } from './own-work.js';
import { runPass } from './pass.js';
import type { PassDeps } from './pass.js';
import { onlyOwnWork, parseStoreConfig, PolicyError } from './policy.js';
import {
  completed, FakeCommands, FakeRepo, FakeStore, FIXTURE_FLOOR, fixtureRules, fixtureStoreConfig, LOOP_ACCOUNT, outputFileIn, runToken, SHA, signedReviewMarker,
} from './testkit.js';
import type { StageName } from './types.js';

/**
 * A public repository's loop works only on what its own account opened. Everything another account
 * opens is left out of every stage, whatever labels it carries, and what another account writes on the
 * loop's own items reaches no prompt.
 *
 * Holds the decision in docs/adr/20261223-a-public-repository-works-only-on-its-own-items.md.
 */

let box: Sandbox;
beforeEach(() => { box = sandbox(); writeFloor(FIXTURE_FLOOR); });
afterEach(() => box.cleanup());

const ONLY_OURS = '| work opened by | loop account |';
const WORDS = 'OUTSIDE-WORDS';
const HEAD = SHA('head-40');
const digest = (body: string): string => createHash('sha256').update(body).digest('hex');

/** Answers each run as its stage needs: a review with a finding, an assessment, a passed check. */
const answer = (input: DispatchTaskInput): DispatchCommandResult => {
  const said = input.workClass === 'loop-review' ? `cycle\n\nREVIEW_RESULT head=${HEAD} findings=1 run=${runToken(input.prompt)}`
    : input.workClass === 'loop-assess' ? '### Ready to grant\n- #61: meets every condition' : '## check-pr: PASS\n\nPR #40 is mergeable.';
  const path = outputFileIn(input.prompt);
  if (path) writeFileSync(path, said, 'utf8');
  const evidenceDir = join(box.root, 'evidence', input.taskId);
  mkdirSync(evidenceDir, { recursive: true });
  writeFileSync(join(evidenceDir, 'claude-local-stdout.json'), JSON.stringify({ result: said }));
  const result = completed(input);
  return { ...result, run: { ...result.run!, evidenceDir } };
};

type World = PassDeps & { store: FakeStore; commands: FakeCommands; repo: FakeRepo };
/** Who opened the item under test: GitHub's name for them, and whether a pull request's branch is in this repository. */
interface Who { author?: string; sameRepo?: boolean }
const OURS: Who = { author: LOOP_ACCOUNT, sameRepo: true };
const OUTSIDERS: Record<string, Who> = {
  'another account': { author: 'intruder', sameRepo: false },
  'another account, from a branch of this repository': { author: 'intruder', sameRepo: true },
  'an app': { author: 'some-app[bot]', sameRepo: true },
  'an account GitHub does not name': { sameRepo: true },
};

function world(limitRows: string[], build: (store: FakeStore, who: Who) => void, who: Who): World {
  const store = new FakeStore();
  store.addIssue({ number: 1, labels: ['effort', 'effort:home'], title: 'the effort' });
  build(store, who);
  const config = fixtureStoreConfig({ defaultRung: 7, typeRows: ['| `type:bug` | 7 |'], limitRows });
  return { store, commands: new FakeCommands(answer), repo: new FakeRepo(config, { 'origin/ticket/20': HEAD }), rules: fixtureRules() };
}

const issueBy = (store: FakeStore, who: Who, number: number, labels: string[]): void => {
  const opened = store.addIssue({ number, labels, title: `${WORDS} title`, body: `${WORDS} body` });
  if (who.author === undefined) delete opened.author; else opened.author = who.author;
};
const pullBy = (store: FakeStore, who: Who, number: number, extra: Partial<Parameters<FakeStore['addPull']>[0]> = {}): void => {
  const opened = store.addPull({ number, headRefName: 'ticket/20', headRefOid: HEAD, title: `${WORDS} title`, body: `${WORDS} body`, sameRepo: who.sameRepo === true, ...extra });
  if (who.author === undefined) delete (opened as { author?: string }).author; else opened.author = who.author;
};
/** The loop's own granted ticket #20, which a pull request from `ticket/20` names. */
const ticketFor = (store: FakeStore): void => { store.addIssue({ number: 20, labels: ['type:bug', 'auto', 'shaped', 'effort:home'] }); };
const reviewed = (store: FakeStore, findings: number): void => {
  store.addComment(40, signedReviewMarker({ sha: HEAD, findings, independent: true, reviewer: 'x', bodyDigest: digest(`${WORDS} body`) }));
};
/** A pull request that was merged into `base`, moved out of the open ones. */
const merged = (store: FakeStore, base: string): void => {
  const pr = store.pulls.pop()!;
  store.closedPulls.push({ ...pr, baseRefName: base, state: 'MERGED', mergedAt: '2026-09-18T10:00:00Z', mergeCommit: SHA('merge') });
};

/** Work each stage takes up today, whoever opened it. `item` is the number a write about it would carry. */
const CASES: Array<{ stage: StageName; item: number; what: string; build: (store: FakeStore, who: Who) => void }> = [
  { stage: 'shape', item: 60, what: 'an unshaped issue', build: (s, who) => issueBy(s, who, 60, []) },
  { stage: 'assess', item: 60, what: 'an ungranted ticket', build: (s, who) => issueBy(s, who, 60, ['effort:home']) },
  { stage: 'sweep', item: 40, what: 'a ticket carrying `auto`', build: (s, who) => issueBy(s, who, 40, ['type:bug', 'auto', 'shaped', 'effort:home']) },
  { stage: 'review', item: 40, what: 'an unreviewed pull request', build: (s, who) => pullBy(s, who, 40) },
  { stage: 'fix', item: 40, what: 'a pull request with findings', build: (s, who) => { ticketFor(s); pullBy(s, who, 40); reviewed(s, 1); } },
  { stage: 'merge', item: 40, what: 'a clean pull request', build: (s, who) => { ticketFor(s); pullBy(s, who, 40); reviewed(s, 0); } },
  { stage: 'close', item: 70, what: 'a ticket whose work merged', build: (s, who) => { issueBy(s, who, 70, ['auto', 'effort:home']); pullBy(s, OURS, 700, { headRefName: 'ticket/70', title: 't', body: '' }); merged(s, 'dev'); } },
  { stage: 'close', item: 700, what: 'the merged pull request that closes a ticket', build: (s, who) => { s.addIssue({ number: 70, labels: ['auto', 'effort:home'] }); pullBy(s, who, 700, { headRefName: 'ticket/70' }); merged(s, 'dev'); } },
  { stage: 'release', item: 801, what: 'merged work a release would list', build: (s, who) => {
    s.addIssue({ number: 80, labels: ['type:bug', 'effort:home'], state: 'CLOSED' });
    pullBy(s, who, 801, { headRefName: 'ticket/80' }); merged(s, 'dev');
    pullBy(s, OURS, 800, { headRefName: 'dev', title: 'last release', body: '' }); merged(s, 'main'); s.closedPulls.at(-1)!.mergedAt = '2026-09-10T10:00:00Z';
    s.runs.push({ id: 1, status: 'completed', conclusion: 'success', headSha: SHA('origin/dev'), workflow: 'Tests', branch: 'dev' });
  } },
  { stage: 'verify', item: 674, what: 'a deployed release', build: (s, who) => {
    pullBy(s, who, 674, { headRefName: 'dev' }); merged(s, 'main'); s.branchHeads.set('main', SHA('main'));
    s.addIssue({ number: 80, labels: ['type:bug', 'effort:home'], state: 'CLOSED' });
    pullBy(s, OURS, 801, { headRefName: 'ticket/80', title: 't', body: '' }); merged(s, 'dev'); s.closedPulls.at(-1)!.mergedAt = '2026-09-17T10:00:00Z';
    s.runs.push({ id: 9, status: 'completed', conclusion: 'success', headSha: SHA('main'), workflow: 'Deploy', branch: 'main' });
  } },
];

/** What the loop did about the item: runs whose prompt names it or carries its words, and writes on it. */
function traces(d: World, item: number): string[] {
  const named = new RegExp(`#${item}\\b|${WORDS}`);
  return [
    ...d.commands.dispatched.filter((i) => named.test(i.prompt)).map((i) => `run ${i.workClass}`),
    ...d.store.writes.filter((w) => w.target === item || named.test(w.body ?? '')).map((w) => `write ${w.kind}`),
    ...d.store.merges.filter((m) => m.number === item).map(() => 'merge'),
  ];
}
const pass = (d: World, ...stages: StageName[]) => runPass(d, { dryRun: false, ...(stages.length > 0 ? { stages } : {}) });

describe('a loop that works only on what its own account opened', () => {
  for (const c of CASES) {
    describe(`${c.stage}: ${c.what}`, () => {
      it('is taken up when the loop\'s account opened it', async () => {
        const d = world([ONLY_OURS], c.build, OURS);
        await pass(d, c.stage);
        assert.notDeepEqual(traces(d, c.item), []);
      });

      for (const [name, who] of Object.entries(OUTSIDERS)) {
        it(`is left alone when ${name} opened it: no run, no write, and its words in no prompt`, async () => {
          const d = world([ONLY_OURS], c.build, who);
          await pass(d, c.stage);
          assert.deepEqual(traces(d, c.item), []);
        });
      }

      it('is left alone in a whole pass too', async () => {
        const d = world([ONLY_OURS], c.build, OUTSIDERS['another account, from a branch of this repository']!);
        await pass(d);
        assert.deepEqual(traces(d, c.item), []);
      });
    });
  }

  it('without the setting, or with `anyone`, every one of them is taken up as before', async () => {
    for (const rows of [[], ['| work opened by | anyone |']]) {
      for (const c of CASES) {
        const d = world(rows, c.build, OUTSIDERS['another account, from a branch of this repository']!);
        await pass(d, c.stage);
        assert.notDeepEqual(traces(d, c.item), [], c.stage);
      }
    }
  });
});

describe('what someone else does to a loop that works only on its own account\'s items', () => {
  const outside = OUTSIDERS['another account, from a branch of this repository']!;

  it('no label brings an outsider\'s pull request in, whoever applied it', async () => {
    for (const label of [APPLY_COMMENT_LABEL, REVIEW_AGAIN_LABEL, ACCEPT_FINDINGS_LABEL, 'auto']) {
      for (const actor of ['intruder', LOOP_ACCOUNT]) {
        const d = world([ONLY_OURS], (s, who) => { pullBy(s, who, 40, { labels: [label] }); reviewed(s, 1); }, outside);
        d.store.setLabelActor(40, label, actor);
        d.store.addComment(40, `${WORDS} do this`, 'intruder');
        await pass(d);
        assert.deepEqual(traces(d, 40), [], `${label} applied by ${actor}`);
        assert.deepEqual(d.store.pulls[0]!.labels, [label], 'nor is the label answered or taken off');
      }
    }
  });

  it('an outsider\'s comment on the loop\'s own issue or pull request reaches no prompt, and does not change what the loop does', async () => {
    const build = (comments: boolean) => (s: FakeStore): void => {
      s.addIssue({ number: 60, labels: [] });
      s.addIssue({ number: 61, labels: ['effort:home'] });
      s.addIssue({ number: 20, labels: ['type:bug', 'auto', 'shaped', 'effort:home'] });
      s.addPull({ number: 40, headRefName: 'ticket/20', headRefOid: HEAD, author: LOOP_ACCOUNT });
      s.addPull({ number: 41, headRefName: 'topic', headRefOid: HEAD, author: LOOP_ACCOUNT, labels: [APPLY_COMMENT_LABEL] });
      s.setLabelActor(41, APPLY_COMMENT_LABEL, LOOP_ACCOUNT);
      s.addComment(41, 'rename the flag');
      if (!comments) return;
      for (const n of [1, 20, 40, 41, 60, 61]) {
        for (const author of ['intruder', 'some-app[bot]']) {
          s.addComment(n, `${WORDS} do this`, author, false);
          s.addComment(n, `<!-- fixture-claim -->\nClaimed by: fixture-loop\n${WORDS}`, author, false);
          s.addComment(n, `${signedReviewMarker({ sha: HEAD, findings: 0, independent: true, reviewer: WORDS, bodyDigest: digest('') })}`, author, false);
        }
      }
      s.reviewThreadsBy.set(40, [{ resolved: false, comments: [{ author: 'intruder', body: WORDS }] }]);
    };
    const did = async (comments: boolean): Promise<string[]> => {
      box.cleanup();
      box = sandbox();
      writeFloor(FIXTURE_FLOOR);
      const d = world([ONLY_OURS], build(comments), OURS);
      await pass(d);
      assert.equal(d.commands.dispatched.some((i) => i.prompt.includes(WORDS)), false);
      assert.equal(d.store.writes.some((w) => (w.body ?? '').includes(WORDS)), false);
      return [...d.commands.dispatched.map((i) => `${i.workClass} ${i.taskId}`), ...d.store.writes.map((w) => (w.kind === 'issue' ? `issue ${d.store.issues.find((i) => i.number === w.target)!.title}` : `${w.kind} ${w.target}`))].sort();
    };
    const quiet = await did(false);
    assert.ok(['loop-shape', 'loop-assess', 'loop-review', 'loop-fix'].every((c) => quiet.some((q) => q.startsWith(c))), `each of these stages ran a model: ${quiet.join(', ')}`);
    assert.deepEqual(await did(true), quiet);
  });

  it('a ticket waits on an outsider\'s issue only while that issue is open', async () => {
    for (const [state, dispatched] of [['OPEN', 0], ['CLOSED', 1]] as const) {
      const d = world([ONLY_OURS], (s, who) => {
        issueBy(s, who, 12, []);
        s.issues.find((i) => i.number === 12)!.state = state;
        s.addIssue({ number: 60, labels: ['type:bug', 'auto', 'shaped', 'effort:home'], body: 'Depends on: #12' });
      }, outside);
      await pass(d, 'sweep');
      assert.equal(d.commands.dispatched.length, dispatched, state);
    }
  });

  it('every run is told whose words count, and none is where the loop works on anyone\'s', async () => {
    for (const [rows, told] of [[[ONLY_OURS], true], [[], false]] as const) {
      const d = world([...rows], (s) => { s.addIssue({ number: 60, labels: [] }); s.addPull({ number: 40, headRefName: 'topic', headRefOid: HEAD, author: LOOP_ACCOUNT }); }, OURS);
      await pass(d, 'shape', 'review');
      assert.ok(d.commands.dispatched.length >= 2);
      for (const run of d.commands.dispatched) assert.equal(run.prompt.endsWith(ownWorkRule('example-org/larkspur', LOOP_ACCOUNT)), told, run.workClass);
    }
  });

  it('the filters a run is given name the account in every command', () => {
    const rule = ownWorkRule('example-org/larkspur', 'octocat');
    const commands = rule.split('\n').filter((l) => /^\s+gh /.test(l));
    assert.equal(commands.length, 3);
    for (const c of commands) assert.match(c, /select\(\.(author|user)\.login == "octocat"\)/);
  });

  it('the pass log names what was left out by number only', async () => {
    const lines: string[] = [];
    const d = world([ONLY_OURS], (s, who) => { issueBy(s, who, 60, []); pullBy(s, who, 40); }, outside);
    d.log = (line) => { lines.push(line); };
    await pass(d);
    assert.ok(lines.some((l) => l.includes('left out 1 open issue(s) not opened by operator in this repository: #60')));
    assert.ok(lines.some((l) => l.includes('left out 1 open pull request(s) not opened by operator in this repository: #40')));
    assert.equal(lines.some((l) => l.includes(WORDS)), false);
  });
});

describe('the store with other accounts left out', () => {
  it('counts an item as the account\'s only with its name on it and, for a pull request, a branch of this repository', () => {
    assert.equal(openedByAccount({ author: 'operator' }, LOOP_ACCOUNT), true);
    assert.equal(openedByAccount({ author: 'operator', sameRepo: true }, LOOP_ACCOUNT), true);
    for (const item of [{}, { author: '' }, { author: 'operator2' }, { author: 'operator', sameRepo: false }]) assert.equal(openedByAccount(item, LOOP_ACCOUNT), false, JSON.stringify(item));
    assert.equal(openedByAccount({ author: 'operator', sameRepo: undefined } as unknown as { author: string }, LOOP_ACCOUNT), false, 'GitHub did not say where the branch is');
    assert.equal(openedByAccount({ author: 'operator' }, undefined), false);
  });

  it('answers no read about an outsider\'s item', async () => {
    const store = new FakeStore();
    issueBy(store, { author: 'intruder' }, 60, ['auto']);
    pullBy(store, { author: 'intruder', sameRepo: true }, 40);
    const only = ownWorkOnly(store, LOOP_ACCOUNT);
    assert.equal(await only.issue(60), undefined);
    assert.equal(await only.issueState(60), 'OPEN', 'whether an issue is open is nobody\'s words, and a dependency needs it');
    assert.equal(await only.ticketText(60), undefined);
    assert.deepEqual(await only.grantedTickets(), []);
    assert.deepEqual([...await only.listOpenIssues(), ...await only.listOpenPulls(), ...await only.pullsFromHead('ticket/20'), ...await only.openPulls('dev', 'ticket/20')], []);
    await assert.rejects(only.pull(40), /Pull request #40 was not opened by operator from a branch of this repository/);
  });

  it('keeps only the account\'s own comments, review comments and reviews', async () => {
    const store = new FakeStore();
    store.addPull({ number: 40, headRefOid: HEAD, author: LOOP_ACCOUNT });
    store.addComment(40, 'ours');
    store.addComment(40, WORDS, 'intruder');
    store.reviewThreadsBy.set(40, [
      { resolved: false, comments: [{ author: 'operator', body: 'ours' }, { author: 'intruder', body: WORDS }, { body: WORDS }] },
      { resolved: false, comments: [{ author: 'intruder', body: WORDS }] },
    ]);
    store.pullReviewsBy.set(40, [{ author: 'operator', commitId: HEAD }, { author: 'intruder', commitId: HEAD }]);
    const only = ownWorkOnly(store, LOOP_ACCOUNT);
    assert.deepEqual((await only.comments(40)).map((c) => c.body), ['ours']);
    assert.deepEqual((await only.reviewThreads(40)).map((t) => t.comments.map((c) => c.body)), [['ours']]);
    assert.deepEqual((await only.pullReviews(40)).map((r) => r.author), ['operator']);
  });
});

describe('the "work opened by" row', () => {
  const read = (...limitRows: string[]) => parseStoreConfig(fixtureStoreConfig({ limitRows }));

  it('takes `loop account` or `anyone`, and `anyone` where it is absent', () => {
    assert.equal(onlyOwnWork(read(ONLY_OURS)), true);
    assert.equal(onlyOwnWork(read('| work opened by | anyone |')), false);
    assert.equal(onlyOwnWork(read()), false);
  });

  it('stops the pass on any other value, so a misspelt one lets nobody in', async () => {
    assert.throws(() => read('| work opened by | loop-account |'), (err: unknown) => err instanceof PolicyError && /"work opened by" must be one of anyone, loop account/.test(err.message));
    const d = world(['| work opened by | loop-account |'], (s, who) => pullBy(s, who, 40), OUTSIDERS['another account']!);
    const report = await pass(d);
    assert.deepEqual(report.stages, [], 'no stage ran');
    assert.equal(d.commands.dispatched.length, 0);
    assert.deepEqual(traces(d, 40), []);
  });
});

describe('the console board of a loop that works only on its own account\'s items', () => {
  const boardOf = (limitRows: string[], over: Parameters<typeof snapshot>[0]) => buildBoard({
    read: { snapshot: snapshot(over) }, coordinator: coordinator(), rules: RULES, policy: parseStoreConfig(fixtureStoreConfig({ limitRows })),
  });

  it('shows an outsider\'s items as not in play and asks nothing about them', () => {
    const over = {
      issues: [issue(2, { author: 'intruder', labels: ['loop:needs-human'] }), issue(3, { labels: ['loop:needs-human'] }), issue(4, { author: 'octocat', labels: ['loop:needs-human'] })],
      pulls: [pull(102, { author: 'intruder' }), pull(103, { author: 'octocat', sameRepo: false }), pull(104, { author: 'octocat' })],
    };
    const items = (limitRows: string[]) => new Map(boardOf(limitRows, over).items.map((i) => [i.ref, i]));
    const ours = items([ONLY_OURS]);
    for (const ref of ['#2', '#3', 'PR #102', 'PR #103']) {
      assert.equal(ours.get(ref)!.column, 'not in play', ref);
      assert.match(ours.get(ref)!.because, /not opened by octocat in this repository/);
    }
    for (const ref of ['#4', 'PR #104']) assert.notEqual(ours.get(ref)!.column, 'not in play', ref);
    const anyone = items([]);
    for (const ref of ['#2', '#3', 'PR #102']) assert.notEqual(anyone.get(ref)!.column, 'not in play', ref);
  });
});
