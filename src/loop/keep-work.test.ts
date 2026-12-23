import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { hostname } from 'node:os';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { RuntimeAdapter } from '../adapters/types.js';
import { createGrant } from '../core/authority.js';
import { writeFloor } from '../core/floor.js';
import { resolvePiStopped } from '../commands.js';
import type { DispatchTaskInput } from '../commands.js';
import { getRun, listRuns, saveRun } from '../core/run.js';
import type { RunRecord } from '../core/run.js';
import { OPERATOR, sandbox } from '../core/testkit.js';
import type { Sandbox } from '../core/testkit.js';
import { worktreeDir } from './context.js';
import { GitRepo } from './git.js';
import { beginWork, earlierWork, openWorktree } from './kept-work.js';
import { STATUS_BLOCKED, STATUS_NEEDS_HUMAN } from './labels.js';
import { parseFixMarkers, parsePrStatus } from './markers.js';
import { coordinatorCommands, loopDir, runPass } from './pass.js';
import type { PassContext, StageName } from './types.js';
import { completed, FakeStore, FIXTURE_FLOOR, fixtureRules, fixtureStoreConfig, loopBody, outputFileIn, signedReviewMarker } from './testkit.js';

// A run that stops before it pushes leaves its work in a worktree the loop then removes. These use a
// real repository, worktree, run store and authority; only GitHub and the model are fakes.

const REPLY = '1. [accepted] Fixed the root cause. Not pushed or committed: a gate failed. Changes remain in the working tree.';
const CONFIG = fixtureStoreConfig({ typeRows: ['| `type:bug` | 4 |'] });

/** A dispatcher on this machine that has ended. */
const gone = () => ({ host: hostname(), pid: spawnSync(process.execPath, ['-e', '']).pid });

let box: Sandbox;
let target: string;
let worktrees: Set<string>;
const git = (dir: string, ...args: string[]): string => execFileSync('git', ['-C', dir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...args], { encoding: 'utf8', stdio: 'pipe' });

/** The real git layer over the fixture repository, whose store configuration is the shared fixture. */
class TargetRepo extends GitRepo {
  override slug(): Promise<string> { return Promise.resolve('example-org/larkspur'); }
  override show(): Promise<string> { return Promise.resolve(CONFIG); }
  override has(): Promise<boolean> { return Promise.resolve(true); }
  override addWorktree(dir: string, ref: string, branch?: string): Promise<void> { worktrees.add(dir); return super.addWorktree(dir, ref, branch); }
  /** How often the files of a worktree were read. */
  snapshots = 0;
  override snapshot(dir: string): Promise<string> { this.snapshots++; return super.snapshot(dir); }
}

function fixture(): void {
  box = sandbox();
  writeFloor(FIXTURE_FLOOR);
  worktrees = new Set();
  target = join(box.root, 'target');
  mkdirSync(target);
  writeFileSync(join(target, '.gitignore'), 'build/\n');
  writeFileSync(join(target, 'code.txt'), 'one\ntwo\nthree\n');
  writeFileSync(join(target, 'gone.txt'), 'to delete\n');
  writeFileSync(join(target, 'picture.bin'), Buffer.from([0, 1, 2, 255, 0]));
  git(target, 'init', '-q', '-b', 'dev');
  // A file stored with CRLF under a rule that stores LF: git calls it modified in any checkout that reads it.
  writeFileSync(join(target, 'mixed.json'), '{\r\n}\r\n');
  git(target, 'add', '.');
  git(target, 'commit', '-qm', 'fixture');
  writeFileSync(join(target, '.gitattributes'), '*.json text eol=crlf\n');
  git(target, 'add', '.gitattributes');
  git(target, 'commit', '-qm', 'attributes');
  git(target, 'branch', 'ticket/20');
  // Its origin is a repository of its own, so a commit made in a worktree is not on it.
  const origin = join(box.root, 'origin.git');
  git(box.root, 'clone', '-q', '--bare', target, origin);
  git(target, 'remote', 'add', 'origin', origin);
  git(target, 'fetch', '-q', 'origin');
}
beforeEach(fixture);
afterEach(() => {
  for (const dir of worktrees) rmSync(dirname(dir), { recursive: true, force: true });
  box.cleanup();
});

/** A ticket's pull request with one finding, or with `stage: 'sweep'` the ticket alone, and a model that does `work`. */
function setup(work: (dir: string, attempt: number, runId: string) => string | undefined, stage: 'fix' | 'sweep' | 'shape' = 'fix') {
  createGrant(OPERATOR, { repos: ['example-org/larkspur'], workClasses: ['loop-fix', 'loop-sweep', 'loop-shape'], triggerSources: ['agentsys-loop:example-org/larkspur'],
    actions: ['author-changes', 'push-branch', 'open-pr'], runtimes: ['pi-local', 'claude-local'], profiles: ['default'],
    perTask: { maxAttempts: 2, maxConcurrentRuns: 1, maxPaidCallUsd: 0 }, aggregate: { windowHours: 24, maxDispatchesPerWindow: 40, maxConcurrentRuns: 9 }, reason: 'fixture' });
  const head = git(target, 'rev-parse', 'ticket/20').trim();
  const store = new FakeStore();
  store.addIssue({ number: 1, labels: ['effort', 'effort:home'] });
  store.addIssue({ number: 20, labels: ['type:bug', ...(stage === 'shape' ? [] : ['auto', 'shaped']), 'effort:home'] });
  const reviewed = (sha: string): void => {
    store.addComment(20, `1. [medium] wrong\n${signedReviewMarker({ sha, findings: 1, independent: true, reviewer: 'x', bodyDigest: createHash('sha256').update('').digest('hex') })}`);
  };
  if (stage === 'fix') {
    store.addPull({ number: 20, headRefOid: head, headRefName: 'ticket/20' });
    store.branchHeads.set('ticket/20', head);
    reviewed(head);
  }
  /** A new commit on the pull request, reviewed with a finding of its own. */
  const push = (): void => {
    git(target, 'checkout', '-q', '--detach', 'origin/ticket/20');
    writeFileSync(join(target, 'pushed.txt'), 'by someone else\n');
    git(target, 'add', '.');
    git(target, 'commit', '-qm', 'more');
    git(target, 'push', '-q', 'origin', 'HEAD:refs/heads/ticket/20');
    const next = git(target, 'rev-parse', 'HEAD').trim();
    git(target, 'checkout', '-q', 'dev');
    store.pulls[0]!.headRefOid = next;
    store.branchHeads.set('ticket/20', next);
    reviewed(next);
  };
  const prompts: string[] = [];
  const adapter = (runtime: 'pi-local' | 'claude-local'): RuntimeAdapter => ({
    capabilities: { runtime, subscriptionId: 'fixture', supportsModelSelection: true, supportsEffortSelection: true, effortLevels: ['low', 'medium', 'high'], reportsEffectiveSettings: false, acceptsCallerSessionId: false, skillInvocationForm: 'fixture' },
    checkReadiness: () => Promise.resolve(undefined),
    readUsage: () => Promise.resolve({ ok: true, reading: { subscriptionId: 'fixture', observedAt: new Date().toISOString(), source: 'fixture', windows: [{ kind: 'five-hour', usedPercent: 1, vendorLabel: 'fixture' }, { kind: 'weekly', usedPercent: 1, vendorLabel: 'fixture' }] } }),
    reconcile: () => Promise.resolve({ kind: 'remote-uncertain', summary: 'no final stop marker', nextAction: 'inspect' }),
    dispatch: (request) => {
      prompts.push(request.task);
      const reply = work(request.repoPath, prompts.length, request.runId);
      const out = getRun(request.runId)?.outputPath ?? outputFileIn(request.task);
      if (reply !== undefined && out) writeFileSync(out, reply);
      const settings = { model: 'm', effort: 'low' };
      return Promise.resolve({ outcome: { kind: reply === undefined ? 'checks-failed' : 'completed', summary: 'runtime settled', nextAction: 'none' }, settings: { requested: settings, resolved: settings, observed: { model: 'unknown', effort: 'unknown' } } });
    },
  });
  const repo = new TargetRepo(target);
  const commands = coordinatorCommands((runtime) => adapter(runtime as 'pi-local'));
  const pass = async (stages: StageName[] | undefined = [stage]) => {
    const report = await runPass({ store, commands, repo, rules: fixtureRules() }, { dryRun: false, ...(stages.length ? { stages } : {}) });
    return report.stages.find((s) => s.stage === stage)!.items[0]!;
  };
  const rounds = () => (store.commentsBy.get(20) ?? []).flatMap((c) => parseFixMarkers(loopBody(c.body)));
  return { store, commands, head, repo, prompts, pass, rounds, push };
}

/** A fix run the loop was killed during, with one change committed and one not. */
async function killedDuring(t: ReturnType<typeof setup>, over: Partial<RunRecord>): Promise<{ dir: string; patch: string; run: RunRecord }> {
  const taskId = `loop-fix-pr20-${t.head.slice(0, 8)}`;
  const ctx = { slug: 'example-org/larkspur', stateDir: loopDir('example-org/larkspur'), repo: t.repo, commands: t.commands, log: () => {} } as unknown as PassContext;
  const dir = worktreeDir(ctx, 'fix-20');
  await openWorktree(ctx, dir, 'origin/ticket/20', 'ticket/20');
  await beginWork(ctx, dir, taskId);
  writeFileSync(join(dir, 'code.txt'), 'committed\n');
  git(dir, 'commit', '-qam', 'fix: x');
  writeFileSync(join(dir, 'later.txt'), 'not committed\n');
  const evidenceDir = join(box.root, 'evidence', 'run_killed');
  mkdirSync(evidenceDir, { recursive: true });
  const run: RunRecord = { ...completed({ taskId, runtime: 'pi-local', actions: ['author-changes'], settings: {} } as unknown as DispatchTaskInput).run!, id: 'run_killed', evidenceDir,
    repo: 'example-org/larkspur', workClass: 'loop-fix', loop: { stage: 'fix', item: 'PR #20', workType: 'type:bug', stopLine: 4, head: t.head, round: 1 }, startedAt: new Date(Date.now() - 60_000).toISOString(), runtimeDispatched: true, admissionId: 'res_killed', ...over };
  saveRun(run);
  mkdirSync(join(box.root, 'reservations'), { recursive: true });
  writeFileSync(join(box.root, 'reservations', 'res_killed.json'), JSON.stringify({ id: 'res_killed', subscriptionId: 'pi-local', taskId, runId: 'run_killed',
    estimate: { fiveHourPercent: 0, weeklyPercent: 1, uncertaintyPercent: 1, basis: 'operator-bound', detail: 'fixture' }, createdAt: new Date().toISOString(), state: run.status === 'running' ? 'held' : 'released' }));
  return { dir, patch: join(evidenceDir, 'worktree.patch'), run };
}
const settle = () => resolvePiStopped(OPERATOR, { runId: 'run_killed', confirmStopped: true, evidence: 'inspected the process group', reason: 'the loop was killed' });
function assertLeft(patch: string, head: string): void {
  const got = applied(patch, head);
  assert.equal(readFileSync(join(got, 'code.txt'), 'utf8'), 'committed\n');
  assert.equal(readFileSync(join(got, 'later.txt'), 'utf8'), 'not committed\n');
}

const patchOf = (said: string): string => {
  const path = /state directory as (evidence\/\S+\.patch)/.exec(said)?.[1];
  assert.ok(path, `no patch named in: ${said}`);
  return join(box.root, path);
};
/** The patch applied at the reviewed head in another clone, which has none of the objects the run made. */
function applied(patch: string, head: string): string {
  const dir = join(box.root, `applied-${worktrees.size}-${createHash('sha1').update(patch).digest('hex').slice(0, 6)}`);
  git(box.root, 'clone', '-q', join(box.root, 'origin.git'), dir);
  git(dir, 'checkout', '-q', '--detach', head);
  git(dir, 'apply', patch);
  return dir;
}

/** Every kind of change a run can leave: edited, new, deleted, binary, executable, and an ignored one. */
function edit(dir: string): void {
  writeFileSync(join(dir, 'code.txt'), 'one\n2\nthree\n');
  mkdirSync(join(dir, 'new folder'), { recursive: true });
  writeFileSync(join(dir, 'new folder', 'é.txt'), 'new\n');
  rmSync(join(dir, 'gone.txt'));
  writeFileSync(join(dir, 'picture.bin'), Buffer.from([0, 9, 9, 255]));
  writeFileSync(join(dir, 'run.sh'), '#!/bin/sh\n');
  chmodSync(join(dir, 'run.sh'), 0o755);
  mkdirSync(join(dir, 'build'), { recursive: true });
  writeFileSync(join(dir, 'build', 'out.txt'), 'ignored');
}
function assertEdited(dir: string): void {
  assert.equal(readFileSync(join(dir, 'code.txt'), 'utf8'), 'one\n2\nthree\n');
  assert.equal(readFileSync(join(dir, 'new folder', 'é.txt'), 'utf8'), 'new\n');
  assert.equal(existsSync(join(dir, 'gone.txt')), false);
  assert.deepEqual([...readFileSync(join(dir, 'picture.bin'))], [0, 9, 9, 255]);
  assert.match(git(dir, 'ls-files', '--stage', '--', 'code.txt'), /^100644/);
  assert.equal(existsSync(join(dir, 'build')), false, 'ignored files are not part of it');
}

describe('a fix run that stops before it pushes', () => {
  it('is no answer when it leaves changes it did not commit, and they are kept as a patch', async () => {
    const t = setup((dir) => { edit(dir); return REPLY; });
    const item = await t.pass();
    assert.match(item.result!, /left changes it did not push/);
    assert.deepEqual(t.rounds(), [], 'no round is posted');
    const patch = patchOf(item.result!);
    assert.equal(dirname(patch), listRuns()[0]!.evidenceDir);
    assertEdited(applied(patch, t.head));
    assert.equal(existsSync([...worktrees][0]!), false, 'the worktree is removed once its work is kept');
  });

  it('is no answer when all it left is one new file', async () => {
    const t = setup((dir) => { writeFileSync(join(dir, 'fix.test.txt'), 'new test\n'); return REPLY; });
    const item = await t.pass();
    assert.match(item.result!, /left changes it did not push/);
    assert.deepEqual(t.rounds(), []);
    assert.equal(readFileSync(join(applied(patchOf(item.result!), t.head), 'fix.test.txt'), 'utf8'), 'new test\n');
  });

  it('keeps a commit it did not push, with what it left uncommitted on top', async () => {
    const t = setup((dir) => {
      writeFileSync(join(dir, 'code.txt'), 'committed\n');
      git(dir, 'commit', '-qam', 'fix: x');
      writeFileSync(join(dir, 'later.txt'), 'not committed\n');
      return REPLY;
    });
    const item = await t.pass();
    assert.match(item.result!, /without pushing, but its local HEAD is/);
    const dir = applied(patchOf(item.result!), t.head);
    assert.equal(readFileSync(join(dir, 'code.txt'), 'utf8'), 'committed\n');
    assert.equal(readFileSync(join(dir, 'later.txt'), 'utf8'), 'not committed\n');
  });

  it('keeps the changes of a run that failed, or whose reply judges nothing', async () => {
    const t = setup((dir, attempt) => { edit(dir); return attempt === 1 ? undefined : 'Waiting for lint.'; });
    for (const said of [/fix run did not finish/, /its reply does not judge the findings/]) {
      const item = await t.pass();
      assert.match(item.result!, said);
      assertEdited(applied(patchOf(item.result!), t.head));
    }
  });

  it('keeps the changes of a run whose dispatch throws', async () => {
    const t = setup((dir) => { edit(dir); throw new Error('the runtime blew up'); });
    const dispatch = t.commands.dispatch.bind(t.commands);
    t.commands.dispatch = async (input) => { await dispatch(input); throw new Error('the coordinator blew up'); };
    await t.pass().catch(() => undefined);
    assertEdited(applied(join(listRuns()[0]!.evidenceDir!, 'worktree.patch'), t.head));
    assert.equal(existsSync([...worktrees][0]!), false);
  });

  it('still posts an answer backed by evidence, when the checkout is as the run found it', async () => {
    const t = setup((dir) => {
      mkdirSync(join(dir, 'build'));
      writeFileSync(join(dir, 'build', 'report.txt'), 'a check\'s ignored output');
      // What a check wrote into the tree, and the run removed as its prompt says.
      writeFileSync(join(dir, 'evidence.md'), 'x');
      rmSync(join(dir, 'evidence.md'));
      // Touched and reread, so git has to look at the content of every file again.
      for (const f of ['code.txt', 'mixed.json']) writeFileSync(join(dir, f), readFileSync(join(dir, f)));
      return '1. [rejected] It is right as it stands: `570 passed`.';
    });
    const item = await t.pass();
    assert.match(item.result!, /answered at .* without a code change/);
    assert.deepEqual(t.rounds(), [{ round: 1, from: t.head, to: t.head }]);
    assert.equal(existsSync([...worktrees][0]!), false);
  });

  it('says so when the changes cannot be saved, and leaves the only copy in place', async () => {
    // A folder where the patch belongs: the write fails, whoever runs the test.
    const t = setup((dir, _attempt, runId) => { edit(dir); mkdirSync(join(getRun(runId)!.evidenceDir!, 'worktree.patch')); return REPLY; });
    const item = await t.pass();
    assert.match(item.result!, /left changes it did not push/, 'the original result is still told');
    assert.match(item.result!, /could not be saved/);
    const dir = [...worktrees][0]!;
    assert.ok(item.result!.includes(basename(dir)), 'it names where they are');
    assert.ok(!item.result!.includes(dirname(dir)), 'the full path is for the log only');
    assert.match(item.result!, /next attempt tries to save it again/);
    assert.equal(readFileSync(join(dir, 'code.txt'), 'utf8'), 'one\n2\nthree\n');
    assert.deepEqual(t.rounds(), []);
    // The cause is gone by the next attempt, which saves what the first one left before it starts.
    const patch = join(listRuns()[0]!.evidenceDir!, 'worktree.patch');
    rmSync(patch, { recursive: true });
    await t.pass();
    assert.ok(t.prompts[1]!.includes(patch));
    assertEdited(applied(patch, t.head));
  });

  it('is no answer when what it left cannot be read', async () => {
    // Git refuses to add a repository that has no commit, so the worktree has no snapshot.
    const t = setup((dir) => { git(dir, 'init', '-q', 'nested'); return REPLY; });
    const item = await t.pass();
    assert.match(item.result!, /left work that could not all be read/);
    assert.match(item.result!, /could not be saved/);
    assert.deepEqual(t.rounds(), []);
    assert.ok(existsSync(join([...worktrees][0]!, 'nested')));
  });

  it('moves the only copy aside when the next attempt cannot save it either', async () => {
    const t = setup((dir, attempt, runId) => {
      if (attempt === 1) { edit(dir); mkdirSync(join(getRun(runId)!.evidenceDir!, 'worktree.patch')); }
      return REPLY;
    });
    await t.pass();
    await t.pass();
    const dir = [...worktrees][0]!;
    const aside = readdirSync(dirname(dir)).filter((n) => n.startsWith(`${basename(dir)}-unsaved-`));
    assert.equal(aside.length, 1);
    assert.equal(readFileSync(join(dirname(dir), aside[0]!, 'code.txt'), 'utf8'), 'one\n2\nthree\n');
  });

  it('saves what a killed loop left in the worktree, committed or not, before the next attempt replaces it', async () => {
    const t = setup(() => REPLY);
    // Recovery has since settled its run.
    const { patch } = await killedDuring(t, { status: 'checks-failed' });
    const item = await t.pass();
    assert.equal(t.prompts.length, 1, item.result ?? item.reason);
    assert.ok(t.prompts[0]!.includes(patch), 'the next attempt is told');
    assertLeft(patch, t.head);
  });

  it('leaves it alone for a fix that a person withdrew before it started', async () => {
    const t = setup(() => REPLY);
    const { dir, patch } = await killedDuring(t, { status: 'checks-failed' });
    const read = t.store.pull.bind(t.store);
    t.store.pull = async (n) => ({ ...await read(n), isDraft: true });
    assert.match((await t.pass()).result!, /became a draft/);
    assert.equal(existsSync(patch), false);
    assert.equal(readFileSync(join(dir, 'later.txt'), 'utf8'), 'not committed\n');
    t.store.pull = read;
    await t.pass();
    assert.equal(t.prompts.length, 1);
    assertLeft(patch, t.head);
  });

  it('leaves it alone while nobody has confirmed the run stopped, gives that one reason, and saves it once that is settled', async () => {
    for (const attempts of [1, 2]) {
      box.cleanup(); fixture();
      const t = setup(() => REPLY);
      const { dir, patch, run } = await killedDuring(t, { status: 'running', dispatchOwner: gone() });
      // With its attempts used up as well, the run comes first: settling it is what a person can do.
      if (attempts === 2) saveRun({ ...run, id: 'run_before', status: 'checks-failed', startedAt: new Date(Date.now() - 120_000).toISOString() });
      for (let n = 0; n < 2; n++) {
        const item = await t.pass();
        assert.match(item.reason, /nobody has confirmed stopped/);
        assert.doesNotMatch(item.reason, /used up/);
      }
      assert.equal(t.prompts.length, 0);
      assert.equal(readFileSync(join(dir, 'later.txt'), 'utf8'), 'not committed\n');
      assert.equal(existsSync(patch), false);
      settle();
      const item = await t.pass();
      if (attempts === 2) {
        assert.match(item.reason, /fix attempts used up/);
        assert.equal(readFileSync(join(dir, 'later.txt'), 'utf8'), 'not committed\n', 'no attempt replaces it, so it stays');
        continue;
      }
      assert.ok(t.prompts[0]!.includes(patch), 'the next attempt is told');
      assertLeft(patch, t.head);
    }
  });

  it('starts nothing beside a run nobody has confirmed stopped, at a new head either: that run works by the folder\'s path', async () => {
    const t = setup(() => REPLY);
    const { dir, patch } = await killedDuring(t, { status: 'running', dispatchOwner: gone() });
    t.push();
    assert.match((await t.pass()).reason, new RegExp(`nobody has confirmed stopped.*--task loop-fix-pr20-${t.head.slice(0, 8)}`));
    assert.equal(t.prompts.length, 0);
    assert.ok(existsSync(join(dir, 'later.txt')));
    settle();
    await t.pass();
    assert.equal(t.prompts.length, 1);
    assertLeft(patch, t.head);
  });

  it('gives the next attempt the patch, then stops at the attempt limit with the pull request labelled and explained', async (c) => {
    const t = setup((dir) => { edit(dir); return REPLY; });
    const first = patchOf((await t.pass([])).result!);
    assert.doesNotMatch(t.prompts[0]!, /earlier attempt/i);
    await t.pass([]);
    assert.ok(t.prompts[1]!.includes(first), 'the second attempt is told where the patch is');
    for (let n = 0; n < 3; n++) await t.pass([]);
    assert.equal(t.prompts.length, 2, 'no attempt past the limit');
    const label = t.store.pulls[0]!.labels.filter((l) => l.startsWith('loop:'));
    assert.ok(label.length === 1 && [STATUS_BLOCKED, STATUS_NEEDS_HUMAN].includes(label[0]!), label.join());
    const said = t.store.commentsBy.get(20)!.filter((m) => parsePrStatus(loopBody(m.body))).at(-1)!.body.split('<details>')[0]!;
    c.diagnostic(said);
    assert.match(said, /Needs you: push a fix/);
    assert.match(said, /kept with a run `agentsys status --task.*worktree\.json/);
    for (const w of t.store.writes) assert.ok(!(w.body ?? '').includes(box.root), `a local path in a public ${w.kind}`);
    assert.match(said, /attempts/);
    assert.match(said, /not pushed|did not push/);
  });
});

describe('a sweep run that stops before it opens a pull request', () => {
  it('keeps what it changed, and tells the attempt that recovers it', async () => {
    const t = setup((dir) => { edit(dir); return 'A gate failed; nothing is pushed.'; }, 'sweep');
    const item = await t.pass();
    assert.match(item.result!, /no pull request after the run/);
    const patch = patchOf(item.result!);
    assertEdited(applied(patch, t.head));
    await t.pass();
    assert.ok(t.prompts[1]!.includes(patch));
  });
});

describe('a shape run that writes its draft into the checkout', () => {
  it('keeps it', async () => {
    const t = setup((dir) => { writeFileSync(join(dir, 'shape.md'), 'the draft\n'); return ''; }, 'shape');
    const item = await t.pass();
    assert.match(item.result!, /no proposal/);
    assert.equal(readFileSync(join(applied(patchOf(item.result!), t.head), 'shape.md'), 'utf8'), 'the draft\n');
  });
});

const HEADS = (dir: string) => git(dir, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/agentsys').split('\n').filter(Boolean).map((l) => l.split(' '));
const commit = (dir: string, file: string, text: string): string => {
  writeFileSync(join(dir, file), text);
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', `add ${file}`);
  return git(dir, 'rev-parse', 'HEAD').trim();
};

describe('a shape run nobody has confirmed stopped', () => {
  it('holds the ticket, whatever text or review it was for', async () => {
    const t = setup(() => 'never', 'shape');
    const other = completed({ taskId: 'loop-shape-review-20-01234567-r0-a1', runtime: 'pi-local', actions: ['author-changes'], settings: {} } as unknown as DispatchTaskInput).run!;
    saveRun({ ...other, id: 'run_lost', repo: 'example-org/larkspur', status: 'running', runtimeDispatched: true, dispatchOwner: gone(), loop: { stage: 'shape-review', item: '#20', workType: 'type:bug', stopLine: 4 } });
    assert.match((await t.pass()).reason, /nobody has confirmed stopped.*--task loop-shape-review-20-01234567-r0-a1/);
    assert.equal(t.prompts.length, 0);
  });
});

describe('commits a fix run made that its last files do not show', () => {
  /** The run says it accepted the finding and pushed nothing: that is posted only when nothing is left behind. */
  async function unposted(work: (dir: string) => string[]): Promise<{ t: ReturnType<typeof setup>; said: string }> {
    let made: string[] = [];
    const t = setup((dir) => { made = work(dir); return REPLY; });
    const said = (await t.pass()).result!;
    assert.deepEqual(t.rounds(), [], said);
    // What git no longer reaches from anywhere else is still reached from the refs, which the result names.
    git(target, 'reflog', 'expire', '--expire=now', '--expire-unreachable=now', '--all');
    git(target, 'gc', '-q', '--prune=now');
    const refs = HEADS(target);
    for (const sha of made) assert.ok(refs.some(([ref, tip]) => said.includes(ref!) && git(target, 'rev-list', tip!).includes(sha)), `${sha} is not kept: ${said}`);
    await t.pass();
    for (const [ref] of refs) assert.ok(t.prompts[1]!.includes(ref!), 'the next attempt is told');
    return { t, said };
  }

  it('keeps every commit of a rebase stopped at a conflict', async () => {
    await unposted((dir) => {
      const first = commit(dir, 'code.txt', 'one\nmine\nthree\n');
      const second = commit(dir, 'second.txt', 'later\n');
      git(dir, 'checkout', '-q', '--detach', t0(dir));
      commit(dir, 'code.txt', 'one\ntheirs\nthree\n');
      git(dir, 'branch', 'onto');
      git(dir, 'checkout', '-q', 'ticket/20');
      assert.throws(() => git(dir, 'rebase', '-q', 'onto'));
      return [first, second];
    });
  });

  it('keeps a commit the run moved away from, on a branch or on none', async () => {
    for (const away of [['checkout', '-q', '--detach', 'HEAD~1'], ['reset', '-q', '--hard', 'HEAD~1']]) {
      box.cleanup(); fixture();
      await unposted((dir) => { const sha = commit(dir, 'code.txt', 'two\n'); git(dir, ...away); return [sha]; });
    }
  });

  it('keeps a branch tip its HEAD was never at, and what a rebase set aside', async () => {
    await unposted((dir) => {
      const sha = git(dir, 'commit-tree', '-p', 'HEAD', '-m', 'made apart', 'HEAD^{tree}').trim();
      git(dir, 'checkout', '-q', '--detach');
      git(dir, 'branch', '-f', 'ticket/20', sha);
      return [sha];
    });
    box.cleanup(); fixture();
    await unposted((dir) => {
      const mine = commit(dir, 'code.txt', 'one\nmine\nthree\n');
      git(dir, 'checkout', '-q', '--detach', t0(dir));
      commit(dir, 'code.txt', 'one\ntheirs\nthree\n');
      git(dir, 'branch', 'onto');
      git(dir, 'checkout', '-q', 'ticket/20');
      writeFileSync(join(dir, 'gone.txt'), 'not committed\n');
      assert.throws(() => git(dir, 'rebase', '-q', '--autostash', 'onto'));
      const entry = git(dir, 'rev-parse', '--absolute-git-dir').trim();
      return [mine, readFileSync(join(entry, 'rebase-merge', 'autostash'), 'utf8').trim()];
    });
  });

  it('keeps a stash the run made, untracked files in it too', async () => {
    await unposted((dir) => { writeFileSync(join(dir, 'new.txt'), 'new\n'); git(dir, 'stash', '-q', '-u'); return [git(dir, 'rev-parse', 'stash@{0}').trim()]; });
  });

  it('leaves a person\'s stash alone and unnamed, whenever they made it', async () => {
    const theirs = (branch: string): string => {
      git(target, 'checkout', '-q', '--ignore-other-worktrees', branch);
      writeFileSync(join(target, 'code.txt'), `theirs on ${branch}\n`);
      git(target, 'stash', '-q');
      const sha = git(target, 'rev-parse', 'stash@{0}').trim();
      git(target, 'checkout', '-q', '--ignore-other-worktrees', 'dev');
      return sha;
    };
    // Before the run, and during it on another branch at the same commit: the answer is posted.
    const before = theirs('ticket/20');
    let during = '';
    const t = setup(() => { during = theirs('dev'); return '1. [rejected] It is right as it stands: `570 passed`.'; });
    assert.match((await t.pass()).result!, /answered at .* without a code change/);
    // On the run's own branch it could be the run's, so the answer waits, and the stash is still not taken.
    box.cleanup(); fixture();
    const u = setup(() => { during = theirs('ticket/20'); return REPLY; });
    const said = (await u.pass()).result!;
    assert.match(said, /left work that could not all be read/);
    assert.match(said, /may be its work too/);
    assert.ok(!said.includes(during.slice(0, 7)));
    assert.deepEqual(HEADS(target), []);
    assert.equal(git(target, 'rev-parse', 'stash@{0}').trim(), during);
    assert.ok(before);
  });

  it('counts neither a commit it pushed nor one a person had in the clone', async () => {
    const t = setup((dir) => {
      git(dir, 'checkout', '-qf', 'theirs');
      git(dir, 'checkout', '-qf', 'ticket/20');
      commit(dir, 'code.txt', 'pushed elsewhere\n');
      git(dir, 'push', '-q', 'origin', 'HEAD:refs/heads/other');
      git(dir, 'reset', '-q', '--hard', 'HEAD~1');
      return '1. [rejected] It is right as it stands: `570 passed`.';
    });
    git(target, 'checkout', '-q', '-b', 'theirs');
    commit(target, 'theirs.txt', 'a person\'s\n');
    git(target, 'checkout', '-q', 'dev');
    assert.match((await t.pass()).result!, /answered at .* without a code change/);
    assert.deepEqual(HEADS(target), []);
  });

  it('starts no attempt over commits it cannot keep, and says on the pull request that it needs a person', async () => {
    const t = setup((dir, attempt) => { if (attempt === 1) { commit(dir, 'code.txt', 'two\n'); git(dir, 'checkout', '-q', '--detach', 'HEAD~1'); } return REPLY; });
    // A ref where the folder of refs belongs.
    git(target, 'update-ref', 'refs/agentsys', 'dev');
    assert.match((await t.pass([])).result!, /could not be saved/);
    const held = /holds work of an earlier run that could not be saved, so no attempt replaces it; the pass log has its path and the cause/;
    assert.match((await t.pass([])).result!, held);
    assert.deepEqual(t.store.pulls[0]!.labels, [STATUS_NEEDS_HUMAN]);
    const written = () => t.store.writes.filter((w) => w.target === 20);
    const said = written().at(-1)!;
    assert.match(said.body!, /needs a person/);
    assert.match(said.body!, held);
    assert.ok(!said.body!.includes(dirname([...worktrees][0]!)), 'a local path in a public comment');
    const once = written().length;
    await t.pass([]);
    assert.equal(written().length, once, 'said once');
    assert.equal(t.prompts.length, 1);
    assert.ok(existsSync([...worktrees][0]!));
    git(target, 'update-ref', '-d', 'refs/agentsys');
    await t.pass();
    assert.equal(HEADS(target).length, 1);
    assert.ok(t.prompts[1]!.includes(HEADS(target)[0]![0]!));
  });
});
/** The commit the pull request was reviewed at, seen from a worktree. */
const t0 = (dir: string): string => git(dir, 'rev-parse', 'origin/ticket/20').trim();

describe('what is saved, and for whom', () => {
  it('does not call a patch saved when git wrote only part of it and reported success', async () => {
    const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    const path = process.env['PATH'];
    // What a full disk does, within bounds: git may write one block, and says nothing. Then a patch that ends
    // cleanly after a file, so that it applies. Never /dev/full here: reading it back has no end.
    for (const short of [`trap '' XFSZ; ulimit -f 1`,
      `${real} "$@"; for a; do case $a in --output=*) f=\${a#--output=};; esac; done; n=$(grep -n '^diff --git' "$f" | tail -1 | cut -d: -f1); head -n $((n - 1)) "$f" > "$f.cut"; mv "$f.cut" "$f"; exit 0`]) {
      box.cleanup(); fixture();
      const bin = join(box.root, 'bin');
      mkdirSync(bin);
      writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase " $* " in *" diff-tree "*" --output="*) ${short};; esac\nexec ${real} "$@"\n`, { mode: 0o755 });
      const t = setup((dir) => { edit(dir); writeFileSync(join(dir, 'long.txt'), 'a line\n'.repeat(2000)); return REPLY; });
      process.env['PATH'] = `${bin}:${path}`;
      let said: string;
      try { said = (await t.pass()).result!; } finally { process.env['PATH'] = path; }
      assert.match(said, /could not be saved/);
      assert.deepEqual(readdirSync(listRuns()[0]!.evidenceDir!).filter((n) => n.startsWith('worktree.patch')), []);
      const dir = [...worktrees].at(-1)!;
      assert.equal(readFileSync(join(dir, 'code.txt'), 'utf8'), 'one\n2\nthree\n');
      // With room again, the next attempt saves it.
      await t.pass();
      assertEdited(applied(join(listRuns().sort((x, y) => x.startedAt.localeCompare(y.startedAt))[0]!.evidenceDir!, 'worktree.patch'), t.head));
    }
  });

  it('writes the patch to a file of its own, not through a link left in its place', async () => {
    const outside = join(box.root, 'outside.txt');
    writeFileSync(outside, 'mine\n');
    const t = setup((dir, _attempt, runId) => { edit(dir); symlinkSync(outside, join(getRun(runId)!.evidenceDir!, 'worktree.patch.partial')); return REPLY; });
    assertEdited(applied(patchOf((await t.pass()).result!), t.head));
    assert.equal(readFileSync(outside, 'utf8'), 'mine\n');
  });

  it('writes a patch up to the size limit, counting each changed file before and after', async () => {
    for (const [limit, saved] of [[26, true], [25, false]] as const) {
      box.cleanup(); fixture();
      // 14 bytes before, 12 after.
      const t = setup((dir) => { writeFileSync(join(dir, 'code.txt'), 'one\n2\nthree\n'); return REPLY; });
      t.repo.patchLimit = limit;
      const said = (await t.pass()).result!;
      assert.equal(existsSync(join(listRuns()[0]!.evidenceDir!, 'worktree.patch')), saved, said);
      assert.equal(/could not be saved: the files it changed are \d+ MB, more than the \d+ MB a patch is made for/.test(said), !saved, said);
      assert.equal(existsSync([...worktrees][0]!), !saved);
    }
  });

  it('keeps the folder of changes too large for a patch, reads it once, and says where it is', async () => {
    const t = setup((dir, attempt) => { writeFileSync(join(dir, 'large.txt'), `${attempt}\n`.repeat(50)); return REPLY; });
    t.repo.patchLimit = 60;
    const record = (n: number) => JSON.parse(readFileSync(join(listRuns().sort((a, b) => a.startedAt.localeCompare(b.startedAt))[n]!.evidenceDir!, 'worktree.json'), 'utf8')) as { folder: string };
    const said = (await t.pass([])).result!;
    const dir = [...worktrees][0]!;
    assert.match(said, /The only copy is its worktree fix-20, .* the next attempt moves it aside/);
    assert.equal(record(0).folder, dir);
    assert.equal(t.repo.snapshots, 2, 'before and after the run');
    await t.pass([]);
    assert.equal(t.repo.snapshots, 4, 'the next attempt reads its own worktree, not the one that was too large');
    const aside = record(0).folder;
    assert.ok(aside.startsWith(`${dir}-unsaved-`));
    assert.equal(readFileSync(join(aside, 'large.txt'), 'utf8'), '1\n'.repeat(50));
    assert.ok(t.prompts[1]!.includes(`are in ${aside}, a copy of the whole checkout`));
    // The attempts are used up: no pass reads or moves anything again, and the comment leads to the folder.
    for (let n = 0; n < 3; n++) await t.pass([]);
    assert.equal(t.repo.snapshots, 4);
    assert.equal(record(1).folder, dir);
    assert.equal(readFileSync(join(dir, 'large.txt'), 'utf8'), '2\n'.repeat(50));
    assert.deepEqual(t.store.pulls[0]!.labels.filter((l) => l.startsWith('loop:')), [STATUS_NEEDS_HUMAN]);
    const comment = t.store.commentsBy.get(20)!.filter((m) => parsePrStatus(loopBody(m.body))).at(-1)!.body;
    assert.match(comment, /agentsys status --task \S+ lists: worktree\.json in its evidence folder says where/);
    for (const w of t.store.writes) assert.ok(!(w.body ?? '').includes(dirname(dir)), `a local path in a public ${w.kind}`);
    // A folder the system cleared is not named to anyone.
    const ctx = { slug: 'example-org/larkspur' } as PassContext;
    const taskId = `loop-fix-pr20-${t.head.slice(0, 8)}`;
    assert.equal(earlierWork(ctx, taskId)?.folder, dir);
    for (const folder of [dir, aside]) rmSync(folder, { recursive: true });
    assert.equal(earlierWork(ctx, taskId), undefined);
  });

  it('keeps the folder and its commits when the note beside it is damaged, says so, and goes on', async () => {
    for (const left of ['', '{"taskId": "loop-f', '{}', 'null']) {
      box.cleanup(); fixture();
      const t = setup(() => REPLY);
      const { dir } = await killedDuring(t, { status: 'checks-failed' });
      const made = git(dir, 'rev-parse', 'HEAD').trim();
      writeFileSync(`${dir}.unsaved.json`, left);
      const logged: string[] = [];
      const ctx = { slug: 'example-org/larkspur', stateDir: loopDir('example-org/larkspur'), repo: t.repo, commands: t.commands, log: (line: string) => logged.push(line) } as unknown as PassContext;
      await openWorktree(ctx, dir, 'origin/ticket/20', 'ticket/20');
      const aside = join(dirname(dir), readdirSync(dirname(dir)).find((n) => n.startsWith(`${basename(dir)}-unsaved-`))!);
      assert.equal(readFileSync(join(aside, 'later.txt'), 'utf8'), 'not committed\n');
      assert.deepEqual(HEADS(target).map(([, sha]) => sha), [made]);
      assert.match(logged.join('\n'), /could not save the changes in \S+fix-20: /);
      assert.ok(logged.some((l) => l.endsWith(`aside to ${aside}`)));
      assert.equal(existsSync(join(dir, 'later.txt')), false, 'the new worktree is a fresh one');
      assert.equal(readFileSync(join(dir, 'code.txt'), 'utf8'), 'one\ntwo\nthree\n');
      assert.equal(existsSync(`${dir}.unsaved.json`), false);
    }
    // Damaged during the run: its answer is not posted, and the next pass goes on.
    box.cleanup(); fixture();
    const t = setup((dir, attempt) => { if (attempt === 1) writeFileSync(`${dir}.unsaved.json`, ''); return REPLY; });
    assert.match((await t.pass()).result!, /left work that could not all be read/);
    await t.pass();
    assert.equal(t.prompts.length, 2);
  });

  it('gives an attempt no work of another repository, nor of a run that names none', async () => {
    const t = setup((dir) => { edit(dir); return 'A gate failed.'; }, 'sweep');
    await t.pass();
    const [run] = listRuns();
    for (const [id, repo] of [['run_other', 'example-org/private'], ['run_none', undefined]] as const) {
      const evidenceDir = join(box.root, 'evidence', id);
      mkdirSync(evidenceDir);
      writeFileSync(join(evidenceDir, 'worktree.patch'), 'private\n');
      writeFileSync(join(evidenceDir, 'worktree.json'), JSON.stringify({ head: t.head, patch: true, refs: [] }));
      const { repo: _own, ...rest } = run!;
      saveRun({ ...rest, ...(repo ? { repo } : {}), id, evidenceDir, startedAt: new Date(Date.now() + 60_000).toISOString() });
    }
    assert.equal(earlierWork({ slug: 'example-org/larkspur' } as PassContext, 'loop-sweep-20')?.patch, join(run!.evidenceDir!, 'worktree.patch'));
    assert.equal(earlierWork({ slug: 'example-org/elsewhere' } as PassContext, 'loop-sweep-20'), undefined);
  });

  it('tells the next sweep which commit the patch is for, and nothing once one delivered', async () => {
    const t = setup((dir) => { edit(dir); return 'A gate failed.'; }, 'sweep');
    await t.pass();
    await t.pass();
    assert.match(t.prompts[1]!, new RegExp(`worktree\\.patch, which \`git apply\` takes at commit ${t.head}`.replace(t.head, git(target, 'rev-parse', 'origin/dev').trim())));
    const ctx = { slug: 'example-org/larkspur' } as PassContext;
    assert.ok(earlierWork(ctx, 'loop-sweep-20'));
    const last = listRuns().sort((a, b) => a.startedAt.localeCompare(b.startedAt)).at(-1)!;
    saveRun({ ...last, delivery: { status: 'delivered', reason: 'fixture', evidence: ['PR #21'] } });
    assert.equal(earlierWork(ctx, 'loop-sweep-20'), undefined);
  });

  it('stops git in a folder it moves aside, so nothing done there reaches the new worktree', async () => {
    for (const cutBefore of [false, true]) {
      box.cleanup(); fixture();
      const t = setup(() => REPLY);
      const { dir, patch } = await killedDuring(t, { status: 'checks-failed' });
      const ctx = { slug: 'example-org/larkspur', stateDir: loopDir('example-org/larkspur'), repo: t.repo, commands: t.commands, log: () => {} } as unknown as PassContext;
      mkdirSync(patch);
      // A loop killed between the two steps: git is stopped, the folder not yet moved.
      if (cutBefore) writeFileSync(join(dir, '.git'), 'gitdir: /set-aside-by-agentsys\n');
      t.push();
      await openWorktree(ctx, dir, 'origin/ticket/20', 'ticket/20');
      const aside = join(dirname(dir), readdirSync(dirname(dir)).find((n) => n.startsWith(`${basename(dir)}-unsaved-`))!);
      assert.equal(readFileSync(join(aside, 'later.txt'), 'utf8'), 'not committed\n');
      for (const args of [['add', '-A'], ['commit', '-qam', 'late'], ['push', 'origin', 'HEAD:ticket/20']]) assert.throws(() => git(aside, ...args), /not a git repository|not point to a valid repository/);
      // Git calls mixed.json modified whenever it rereads it, which depends on when the checkout wrote its index.
      assert.equal(git(dir, 'status', '--porcelain', '--', ':!mixed.json'), '');
      assert.ok(existsSync(join(dir, 'pushed.txt')));
    }
  });
});
