import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { writeFloor } from '../core/floor.js';
import { sandbox } from '../core/testkit.js';
import type { Sandbox } from '../core/testkit.js';
import { GitRepo } from './git.js';
import { runPass } from './pass.js';
import { atSize, parseStoreConfig, reviewTiersFor, sizeLeavesOut } from './policy.js';
import { FakeCommands, FakeRepo, FakeStore, FIXTURE_FLOOR, fixtureRules, fixtureStoreConfig, replied, runToken, SHA } from './testkit.js';

const BANDS = [
  '| pi-local | model-other-1 | low | 100 | 5 | 20 | 3 |',
  '| pi-local | model-other-1 | medium | 1000 | 20 | 30 | 5 |',
  '| pi-local | model-other-1 | high | any | any | 40 | 8 |',
];
const config = (effortBandRows: string[] = BANDS): string => fixtureStoreConfig({
  effortBandRows, limitRows: ['| review size leaves out | `**/package-lock.json`, **/evidence/** |'],
});

describe('a review\'s effort follows the size of the pull request (20261222-review-effort-follows-size)', () => {
  const first = (lines: number, files: number) => {
    const policy = parseStoreConfig(config());
    const { effort, fiveHourPercent, weeklyPercent, order } = atSize(policy, reviewTiersFor(policy, 'claude'), { lines, files })[0]!;
    return [effort, fiveHourPercent, weeklyPercent, order];
  };

  it('takes the first row both the lines and the files fit, with that row\'s bounds', () => {
    assert.deepEqual(first(100, 5), ['low', 20, 3, 1]);
    assert.deepEqual(first(101, 5), ['medium', 30, 5, 1]);
    assert.deepEqual(first(3, 6), ['medium', 30, 5, 1]);
    assert.deepEqual(first(1001, 1), ['high', 40, 8, 1]);
    assert.deepEqual(first(1, 21), ['high', 40, 8, 1]);
  });

  it('leaves other models, and a size no row takes, at the ladder\'s own row', () => {
    const policy = parseStoreConfig(config(BANDS.slice(0, 1)));
    const ladder = reviewTiersFor(policy, 'claude');
    assert.deepEqual(atSize(policy, ladder, { lines: 5, files: 1 }).slice(1), ladder.slice(1));
    assert.deepEqual(atSize(policy, ladder, { lines: 101, files: 1 }), ladder);
  });

  it('refuses rows out of order, for a model the ladder does not run, or with a bound that is not a number', () => {
    const row = (lines: string, files: string): string => `| pi-local | model-other-1 | low | ${lines} | ${files} | 20 | 3 |`;
    for (const second of [row('99', '9'), row('999', '4')]) {
      assert.throws(() => parseStoreConfig(config([row('100', '5'), second])), /smallest size to the largest/);
    }
    assert.throws(() => parseStoreConfig(config(['| pi-local | model-typo | low | 100 | 5 | 20 | 3 |'])), /No Review ladder row runs model-typo on pi-local/);
    assert.throws(() => parseStoreConfig(config(['| pi-local | model-other-1 | low | some | 5 | 20 | 3 |'])), /Up to lines is not a whole number/);
  });

  it('reads the paths to leave out, and none without the row', () => {
    assert.deepEqual(sizeLeavesOut(parseStoreConfig(config())), ['**/package-lock.json', '**/evidence/**']);
    assert.deepEqual(sizeLeavesOut(parseStoreConfig(fixtureStoreConfig())), []);
  });
});

describe('the review stage sizes a pull request before it picks a tier', () => {
  let box: Sandbox;
  beforeEach(() => { box = sandbox(); writeFloor(FIXTURE_FLOOR); });
  afterEach(() => box.cleanup());

  function setup(text: string, size?: { lines: number; files: number }) {
    const store = new FakeStore();
    store.addIssue({ number: 1, labels: ['effort', 'effort:home'] });
    store.addIssue({ number: 20, labels: ['type:bug', 'auto', 'shaped', 'effort:home'] });
    store.addPull({ number: 20, headRefOid: SHA('head-1'), labels: [], body: '', headRefName: 'ticket/20' });
    const commands = new FakeCommands((input) => replied(input, `summary\nREVIEW_RESULT head=${SHA('head-1')} findings=0 run=${runToken(input.prompt)}`));
    const repo = new FakeRepo(text);
    if (size) repo.size = size;
    const logged: string[] = [];
    const run = async (dryRun = false) => {
      const report = await runPass({ store, commands, repo, rules: fixtureRules(), log: (l) => { logged.push(l); } }, { dryRun });
      const item = report.stages.find((s) => s.stage === 'review')!.items.find((i) => i.ref === 'PR #20')!;
      return { detail: item.reason, dispatched: commands.dispatched.filter((i) => i.workClass === 'loop-review') };
    };
    return { store, repo, run, logged };
  }

  it('reviews a small one at the small row\'s effort, held to its bounds, and says why', async () => {
    const t = setup(config(), { lines: 40, files: 2 });
    const { detail, dispatched } = await t.run();
    assert.equal(dispatched.length, 1);
    assert.deepEqual([dispatched[0]!.settings.model, dispatched[0]!.settings.effort], ['model-other-1', 'low']);
    assert.deepEqual([dispatched[0]!.estimate.fiveHourPercent, dispatched[0]!.estimate.weeklyPercent], [20, 3]);
    assert.match(detail, /changes 40 lines in 2 files/);
    assert.deepEqual(t.repo.sized, [{ base: 'origin/dev', head: SHA('head-1'), leaveOut: ['**/package-lock.json', '**/evidence/**'] }]);
    assert.ok((t.store.commentsBy.get(20) ?? []).some((c) => c.body.includes('model-other-1·low')), 'the comment names the effort that ran');
  });

  it('names the same effort in a dry run', async () => {
    assert.match((await setup(config(), { lines: 40, files: 2 }).run(true)).detail, /would review on model-other-1·low/);
  });

  it('keeps the ladder\'s row when the size cannot be read, and says so', async () => {
    const t = setup(config([BANDS[0]!]));
    const { detail, dispatched } = await t.run();
    assert.equal(dispatched[0]!.settings.effort, 'high');
    assert.equal(dispatched[0]!.estimate.weeklyPercent, 1);
    assert.match(detail, /size unreadable/);
    assert.ok(t.logged.some((l) => /PR #20: its size could not be read \(fatal: bad revision\), so the review ladder's own effort stands/.test(l)));
  });

  it('reads no diff without the table, or for a review already recorded at this head', async () => {
    const without = setup(fixtureStoreConfig(), { lines: 1, files: 1 });
    await without.run();
    assert.deepEqual(without.repo.sized, []);
    const t = setup(config(), { lines: 1, files: 1 });
    await t.run();
    await t.run();
    assert.equal(t.repo.sized.length, 1);
  });
});

describe('the size of a change, read from git', () => {
  let dir: string;
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.org', ...args], { encoding: 'utf8' }).trim();
  const write = (file: string, content: string) => { mkdirSync(dirname(join(dir, file)), { recursive: true }); writeFileSync(join(dir, file), content); };
  const lines = (n: number, tag = 'line') => Array.from({ length: n }, (_, i) => `${tag} ${i}\n`).join('');
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'agentsys-size-'));
    git('init', '-q', '-b', 'base');
    write('src/moved.ts', lines(50));
    write('src/edited.ts', lines(10));
    git('add', '-A'); git('commit', '-qm', 'one');
    git('checkout', '-qb', 'work');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('counts what the branch changed: moves as edits, left-out paths not at all', async () => {
    renameSync(join(dir, 'src/moved.ts'), join(dir, 'src/renamed.ts'));
    write('src/edited.ts', lines(9) + 'other\n');
    write('src/3\t4\todd name.ts', lines(3));
    write('package-lock.json', lines(900));
    write('web/package-lock.json', lines(900));
    write('verification/evidence/run/log.txt', lines(900));
    git('add', '-A'); git('commit', '-qm', 'two');
    const head = git('rev-parse', 'HEAD');
    // The base moving on is not the pull request's change.
    git('checkout', '-q', 'base'); write('later.ts', lines(70)); git('add', '-A'); git('commit', '-qm', 'later');

    const repo = new GitRepo(dir);
    assert.deepEqual(await repo.changeSize('base', head, ['**/package-lock.json', '**/evidence/**']), { lines: 5, files: 3 });
    assert.deepEqual(await repo.changeSize('base', head, []), { lines: 2705, files: 6 });
    assert.deepEqual(await repo.changeSize('base', 'base', []), { lines: 0, files: 0 });
    await assert.rejects(repo.changeSize('base', 'nowhere', []));
  });

  it('does not let one NUL byte hide the lines of a file', async () => {
    write('hidden.ts', `// \0\n${lines(20)}`);
    git('add', '-A'); git('commit', '-qm', 'two');
    const repo = new GitRepo(dir);
    const size = await repo.changeSize('base', 'work', []);
    assert.deepEqual(size, { lines: Infinity, files: 1 });
    const policy = parseStoreConfig(config());
    assert.equal(atSize(policy, reviewTiersFor(policy, 'claude'), size)[0]!.effort, 'high', 'the row for any size');
    assert.deepEqual(await repo.changeSize('base', 'work', ['*.ts']), { lines: 0, files: 0 });
  });
});
