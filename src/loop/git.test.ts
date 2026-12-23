import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { GitRepo } from './git.js';

/*
 * One change to the shared clone at a time, however many runs share it
 * (docs/adr/20261221-runs-dispatch-concurrently.md).
 */

let dir: string;
let originalPath: string | undefined;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'agentsys-git-')); originalPath = process.env['PATH']; });
afterEach(() => {
  if (originalPath === undefined) delete process.env['PATH']; else process.env['PATH'] = originalPath;
  rmSync(dir, { recursive: true, force: true });
});

/** What one run does to the clone: fetch, take a worktree, give it back. */
async function cycle(repo: GitRepo, n: number, ref: string): Promise<void> {
  const worktree = join(dir, 'worktrees', `run-${n}`);
  await repo.fetch([ref]);
  // Half take a branch, as a fix does; half a detached head, as a review does.
  await repo.addWorktree(worktree, `origin/${ref}`, n % 2 === 0 ? `ticket/${n}` : undefined);
  await repo.removeWorktree(worktree);
}

describe('changes to the shared clone', () => {
  it('never overlap under ten runs, on a git that fails when they do', async () => {
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'bin', 'git'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(4);
const lock = ${JSON.stringify(join(dir, 'held'))};
try { fs.mkdirSync(lock); } catch { console.error('fatal: overlapped with another git change'); process.exit(128); }
fs.appendFileSync(${JSON.stringify(join(dir, 'calls'))}, args.slice(0, 2).join(' ') + '\\n');
if (args[0] === 'worktree' && args[1] === 'add') fs.mkdirSync(args.find((a) => a.includes('worktrees')), { recursive: true });
if (args[0] === 'worktree' && args[1] === 'remove') fs.rmSync(args.at(-1), { recursive: true });
setTimeout(() => fs.rmdirSync(lock), 15);
`, { mode: 0o700 });
    process.env['PATH'] = `${join(dir, 'bin')}:${originalPath ?? ''}`;
    // Two objects on one clone, as the loop and its improve stage can hold.
    const repos = [new GitRepo(join(dir, 'clone')), new GitRepo(join(dir, 'clone', '.'))];
    await Promise.all(Array.from({ length: 10 }, (_, n) => cycle(repos[n % 2]!, n, 'dev')));
    const calls = readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n');
    assert.equal(calls.filter((c) => c === 'worktree add').length, 10);
    assert.equal(calls.filter((c) => c === 'worktree remove').length, 10);
    assert.equal(calls.filter((c) => c.startsWith('fetch')).length, 10);
  });

  it('all succeed for ten runs on a real clone, and leave no worktree behind', async () => {
    const git = (...args: string[]): string => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: 'pipe' });
    git('init', '-q', '-b', 'dev', 'origin');
    git('-C', 'origin', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-q', '--allow-empty', '-m', 'fixture');
    for (let n = 0; n < 10; n++) git('-C', 'origin', 'branch', `topic-${n}`);
    git('clone', '-q', 'origin', 'clone');
    const repo = new GitRepo(join(dir, 'clone'));
    await Promise.all(Array.from({ length: 10 }, (_, n) => cycle(repo, n, `topic-${n}`)));
    assert.equal(git('-C', 'clone', 'worktree', 'list').trim().split('\n').length, 1);
    for (let n = 0; n < 10; n++) assert.ok(!existsSync(join(dir, 'worktrees', `run-${n}`)));
  });

  it('all succeed when every run fetches the same base while it moves, and a model fetches it from its own worktree', async () => {
    const git = (...args: string[]): string => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: 'pipe' });
    const push = (): string => git('-C', 'origin', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-q', '--allow-empty', '-m', 'fixture');
    git('init', '-q', '-b', 'dev', 'origin');
    push();
    git('clone', '-q', 'origin', 'clone');
    git('-C', 'clone', 'worktree', 'add', '-q', '--detach', join(dir, 'model'), 'origin/dev');
    const repos = [new GitRepo(join(dir, 'clone')), new GitRepo(join(dir, 'clone', '.'))];
    for (let round = 0; round < 6; round++) {
      push();
      // Its own git may lose the race; the loop's must not.
      const model = [0, 1, 2].map(() => new Promise((done) => execFile('git', ['-C', join(dir, 'model'), 'fetch', '-q', 'origin', 'dev'], done)));
      await Promise.all(Array.from({ length: 6 }, (_, n) => cycle(repos[n % 2]!, n, 'dev')));
      await Promise.all(model);
      assert.equal(git('-C', 'clone', 'rev-parse', 'origin/dev'), git('-C', 'origin', 'rev-parse', 'dev'));
    }
    assert.equal(git('-C', 'clone', 'worktree', 'list').trim().split('\n').length, 2, 'the model\'s worktree is left alone');
  });

  it('have the refs and the move of a run\'s kept work among them, and do not wait for its patch', async () => {
    const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    const git = (...args: string[]): string => execFileSync(real, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...args], { cwd: dir, encoding: 'utf8', stdio: 'pipe' });
    git('init', '-q', '-b', 'dev', 'origin');
    git('-C', 'origin', 'commit', '-q', '--allow-empty', '-m', 'fixture');
    git('clone', '-q', 'origin', 'clone');
    const repo = new GitRepo(join(dir, 'clone'));
    const worktree = join(dir, 'worktrees', 'run');
    await repo.addWorktree(worktree, 'origin/dev');
    const [before, marks] = [await repo.snapshot(worktree), await repo.commitMarks(worktree)];
    writeFileSync(join(worktree, 'code.txt'), 'changed\n');
    git('-C', worktree, 'add', '.');
    git('-C', worktree, 'commit', '-qm', 'fix: x');

    // A fetch in flight until the test lets it end, or for ten seconds.
    const go = join(dir, 'go');
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'bin', 'git'), `#!/bin/sh\ncase " $* " in *" fetch "*) n=0; while [ ! -e '${go}' ] && [ $n -lt 500 ]; do sleep 0.02; n=$((n + 1)); done;; esac\nexec ${real} "$@"\n`, { mode: 0o755 });
    process.env['PATH'] = `${join(dir, 'bin')}:${originalPath ?? ''}`;
    /** Whether `work` ends while that fetch is in flight. */
    const besideAFetch = async (work: () => Promise<unknown>, ms: number): Promise<boolean> => {
      rmSync(go, { force: true });
      const fetching = repo.fetch(['dev']);
      const mine = work();
      const ended = await Promise.race([mine.then(() => true), new Promise<boolean>((done) => { setTimeout(() => done(false), ms).unref(); })]);
      writeFileSync(go, '');
      await Promise.all([fetching, mine]);
      return ended;
    };
    const patch = join(dir, 'worktree.patch');
    assert.equal(await besideAFetch(async () => repo.writePatch(worktree, before, await repo.snapshot(worktree), patch), 8000), true, 'the patch');
    assert.match(readFileSync(patch, 'utf8'), /changed/);
    assert.equal(await besideAFetch(() => repo.keepCommits(worktree, marks, 'run_x'), 1000), false, 'the refs');
    assert.match(git('-C', 'clone', 'for-each-ref', 'refs/agentsys'), /refs\/agentsys\/run_x\//);
    assert.equal(await besideAFetch(() => repo.setAside(worktree, `${worktree}-aside`), 1000), false, 'the move');
    assert.ok(existsSync(join(dir, 'worktrees', 'run-aside', 'code.txt')));
  });

  it('are tried again when another process holds one of git\'s lock files, and one failure does not stop the next', async () => {
    const git = (...args: string[]): string => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: 'pipe' });
    git('init', '-q', '-b', 'dev', 'origin');
    git('-C', 'origin', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-q', '--allow-empty', '-m', 'fixture');
    git('clone', '-q', 'origin', 'clone');
    git('-C', 'origin', 'branch', 'topic');
    const repo = new GitRepo(join(dir, 'clone'));
    // A model's own git, in its worktree, holds the ref for a moment.
    const lock = join(dir, 'clone', '.git', 'refs', 'remotes', 'origin', 'topic.lock');
    writeFileSync(lock, '');
    setTimeout(() => rmSync(lock), 200);
    const missing = repo.fetch(['no-such-branch']);
    const held = repo.fetch(['+refs/heads/topic:refs/remotes/origin/topic']);
    await assert.rejects(missing, /no-such-branch/);
    await held;
    assert.equal(git('-C', 'clone', 'rev-parse', 'origin/topic'), git('-C', 'origin', 'rev-parse', 'topic'));
  });
});
