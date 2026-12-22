import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createCoordinatorCommands } from '../commands.js';
import { OPERATOR, sandbox } from '../core/testkit.js';
import type { Sandbox } from '../core/testkit.js';
import { GitRepo } from '../loop/git.js';
import { GhStore } from '../loop/github.js';
import { fixtureStoreConfig } from '../loop/testkit.js';
import { createConsoleCommands } from './commands.js';
import { FileStore } from './file-store.js';
import { consoleTarget } from './service.js';
import { ghGraphql, GhSnapshotSource, LastGoodSnapshot } from './snapshot.js';
import type { SnapshotSource } from './snapshot.js';
import { FIXTURE_SLUG, fixtureTargetRepo, issue, proposal, snapshot, writeStoreFile } from './testkit.js';

/**
 * A `gh` or `git` that never ends must not hold the console: its reads are
 * stopped after a limit and are ordinary failed reads. Stand-ins on PATH hang
 * while a flag file is there.
 */

/** Long enough for a real command on a busy machine. */
const LIMIT = 3_000;

let box: Sandbox;
let dir: string;
let path: string | undefined;

beforeEach(() => {
  box = sandbox();
  dir = mkdtempSync(join(tmpdir(), 'console-limits-'));
  const git = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const pages = JSON.stringify({ data: { repository: Object.fromEntries(['issues', 'pullRequests'].map((k) => [k, { pageInfo: { hasNextPage: false }, nodes: [] }])) } });
  standIn('gh', `cat > /dev/null\necho $$ >> '${dir}/pids'\n[ -e '${dir}/hang-gh' ] && exec sleep 600\necho '${pages}'`);
  standIn('git', `for a in "$@"; do case "$a" in fetch|cat-file) [ -e '${dir}/hang-git' ] && exec sleep 600;; esac; done\nexec '${git}' "$@"`);
  path = process.env['PATH'];
  process.env['PATH'] = `${dir}${delimiter}${path}`;
});
afterEach(() => {
  process.env['PATH'] = path;
  box.cleanup();
  rmSync(dir, { recursive: true, force: true });
});

function standIn(name: string, script: string): void {
  writeFileSync(join(dir, name), `#!/bin/sh\n${script}\n`);
  chmodSync(join(dir, name), 0o755);
}
const hang = (what: 'gh' | 'git'): void => writeFileSync(join(dir, `hang-${what}`), '');
const answer = (what: 'gh' | 'git'): void => rmSync(join(dir, `hang-${what}`));

const running = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

describe('the console’s reads are time-limited', () => {
  it('stops a store query that never ends, keeps the last read marked stale, and reads again after', async () => {
    const saved = new LastGoodSnapshot(new GhSnapshotSource('o/r', ghGraphql(LIMIT)), join(dir, 'snap.json'));
    hang('gh');
    const failed = await saved.refresh({ issues: [], pulls: [] });
    assert.match(failed.stale?.error ?? '', /gh api graphql did not answer in 3 s and was stopped/);
    const pids = readFileSync(join(dir, 'pids'), 'utf8').trim().split('\n').map(Number);
    // A killed process is gone once it has run and been reaped, which a loaded machine takes a while over.
    const deadline = Date.now() + 10_000;
    while (pids.some(running) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(pids.filter(running), [], 'the stopped calls are killed, not left behind');
    answer('gh');
    assert.equal((await saved.refresh({ issues: [], pulls: [] })).stale, undefined);
  });

  it('limits every store read the console makes when the store is given a limit', async () => {
    const store = new GhStore('o/r', undefined, LIMIT);
    hang('gh');
    const stopped = /did not answer in 3 s and was stopped/;
    await Promise.all([
      assert.rejects(store.listOpenIssues(), stopped),
      assert.rejects(store.comments(1), stopped),
      assert.rejects(store.listOpenPulls(), stopped),
      assert.rejects(store.openPulls('dev', 'x'), stopped),
      assert.rejects(store.branchHead('x'), stopped),
    ]);
    assert.equal(await store.issueState(1), 'UNKNOWN');
  });

  it('stops a git command that never ends, and does not take a stopped one for an absent file', async () => {
    const { path: target } = fixtureTargetRepo(dir, fixtureStoreConfig());
    const repo = new GitRepo(target, LIMIT);
    hang('git');
    await assert.rejects(repo.fetch(['dev']), /git fetch did not answer in 3 s and was stopped/);
    await assert.rejects(repo.has('origin/dev', 'tickets/store-config.md'), /did not answer/);
    answer('git');
    await repo.fetch(['dev']);
    assert.equal(await repo.has('origin/dev', 'no-such-file'), false);
  });

  it('refuses an act in words while GitHub or the fetch hangs, and works again after', async () => {
    const { path: target } = fixtureTargetRepo(dir, fixtureStoreConfig());
    const held = snapshot({ issues: [issue(1, { body: 'b', comments: [proposal('b')] })] });
    const storePath = join(dir, 'store.json');
    writeStoreFile(storePath, held);
    const github = new GhSnapshotSource(FIXTURE_SLUG, ghGraphql(LIMIT));
    const source: SnapshotSource = { read: (referenced) => github.read(referenced).then(() => held) };
    const repo = new GitRepo(target, LIMIT);
    const c = createConsoleCommands({
      target: await consoleTarget(repo, source), store: new FileStore(storePath), git: new GitRepo(target),
      coordinator: createCoordinatorCommands(), mergeStage: () => Promise.reject(new Error('unused')),
    });
    const expected = (await c.inspect('#1', { refresh: 'wait' })).actionToken!;
    const act = () => c.act(OPERATOR, { ref: '#1', action: 'apply-shaped', expected });

    hang('gh');
    const behind = c.view({ refresh: 'wait' });
    await assert.rejects(act(), /The store read failed\. Refresh Inspect when the store is available; no action was taken\./);
    assert.match((await behind).board.stale?.error ?? '', /did not answer/);
    answer('gh');

    hang('git');
    await assert.rejects(act(), /The current policy or store could not be read\..*no action was taken\./);
    answer('git');

    assert.equal((await c.view({ refresh: 'wait' })).board.stale, undefined);
    await act();
    assert.ok(existsSync(storePath));
    assert.match(readFileSync(storePath, 'utf8'), /"add-labels"/);
  });
});
