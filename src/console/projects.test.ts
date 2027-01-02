import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, closeSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createCoordinatorCommands } from '../commands.js';
import { getRun, listRuns, lostDispatcher, saveRun } from '../core/run.js';
import type { RunRecord } from '../core/run.js';
import { OPERATOR, sandbox } from '../core/testkit.js';
import type { Sandbox } from '../core/testkit.js';
import { FIXTURE_MARKER_PREFIX, fixtureStoreConfig } from '../loop/testkit.js';
import type { StoreFile } from './file-store.js';
import { readPauses } from './pauses.js';
import { findProjects, recordsFor, WorkerProject } from './projects.js';
import type { FoundProject, ProjectSource } from './projects.js';
import { saveScorecard } from '../eval/scorecard.js';
import { consoleRecords } from './records.js';
import { card, fixtureTargetRepo, issue, proposal, snapshot, writeStoreFile } from './testkit.js';

let box: Sandbox;
let dir: string;
const open: WorkerProject[] = [];
beforeEach(() => { box = sandbox(); dir = mkdtempSync(join(tmpdir(), 'console-projects-')); });
afterEach(async () => {
  await Promise.all(open.splice(0).map((p) => p.close()));
  box.cleanup();
  rmSync(dir, { recursive: true, force: true });
});

/** A repository whose store marks its comments with `prefix`, with one proposal waiting on #12. */
function world(repo: string, prefix: string): Required<ProjectSource> {
  const root = mkdtempSync(join(dir, 'w-'));
  const config = fixtureStoreConfig({ protocolRows: [
    `| marker prefix | ${prefix} |`, '| release branch | main |', '| deploy workflow | Deploy |',
    '| deploy scope command | node scripts/agent-system/resolve-deploy-scope.mjs {deploy-jobs} {deploy-workflow} |',
  ] });
  const { path } = fixtureTargetRepo(root, config, repo);
  const storeFile = join(root, 'store.json');
  const draft = proposal('b');
  writeStoreFile(storeFile, snapshot({ repo, issues: [issue(12, { body: 'b', comments: [{ ...draft, body: draft.body.replaceAll(FIXTURE_MARKER_PREFIX, prefix) }] })] }));
  return { repoPath: path, storeFile };
}

const none = async (): Promise<[]> => [];
const writes = (storeFile: string): StoreFile['writes'] => (JSON.parse(readFileSync(storeFile, 'utf8')) as StoreFile).writes;
const start = (found: FoundProject[]): WorkerProject[] => {
  const projects = found.map((f) => new WorkerProject(f, consoleRecords));
  open.push(...projects);
  return projects;
};
const within = <T>(ms: number, promise: Promise<T>): Promise<T | 'no answer'> =>
  Promise.race([promise, new Promise<'no answer'>((done) => setTimeout(done, ms, 'no answer').unref())]);

describe('the projects of one console', () => {
  it('takes every armed repository and each named one, once, under ids that do not collide', async () => {
    const named = world('example-org/larkspur', 'lark');
    const other = world('other-org/larkspur', 'lark');
    const found = await findProjects([named, other, { repoPath: dir }], async () => [
      { repoPath: '/armed/larkspur', intervalSeconds: 900, slug: 'example-org/larkspur', unit: 'u', legacy: false },
      { repoPath: '/armed/heron', intervalSeconds: 900, slug: 'example-org/heron', unit: 'u2', legacy: false },
    ]);
    assert.deepEqual(found.map((f) => [f.id, f.repo, f.repoPath === named.repoPath]), [
      ['larkspur', 'example-org/larkspur', true], ['larkspur-2', 'other-org/larkspur', false], [found[2]!.id, '', false],
      ['heron', 'example-org/heron', false],
    ]);
    assert.match(found[2]!.error!, /git|origin/i);
    const [bad] = start([found[2]!]);
    assert.equal(bad!.failure(), found[2]!.error);
    await assert.rejects(bad!.console.view(), { name: 'ProjectUnavailable' });
  });

  it('reads no armed repository once a fixture store is given, and lists it all the same', async () => {
    const armed = async () => [{ repoPath: '/armed/heron', intervalSeconds: 900, slug: 'example-org/heron', unit: 'u', legacy: false }];
    const [, heron] = await findProjects([world('example-org/larkspur', 'lark')], armed);
    assert.equal(heron!.repo, 'example-org/heron');
    assert.match(heron!.error!, /fixture store/);
    const [project] = start([heron!]);
    assert.equal(project!.thread(), undefined, 'no thread, so nothing of it is read');
    await assert.rejects(project!.console.view(), { name: 'ProjectUnavailable' });
    // Without one, every armed repository is read.
    const [, live] = await findProjects([{ repoPath: world('example-org/larkspur-2', 'lark').repoPath }], armed);
    assert.equal(live!.error, undefined);
  });

  it('reads and acts on two stores with different marker prefixes at once, and reaches only the chosen one', async () => {
    const a = world('example-org/larkspur', 'lark');
    const b = world('example-org/heron', 'heron');
    const [larkspur, heron] = start(await findProjects([a, b], none));
    const facts = await Promise.all([larkspur!, heron!].map((p) => p.console.facts({ refresh: 'wait' })));
    for (const f of facts) assert.deepEqual(f.board!.items.map((i) => [i.ref, i.station, i.ask]), [['#12', 'shape', 'approve']]);

    const [mine, theirs] = await Promise.all([heron!, larkspur!].map((p) => p.console.inspect('#12', { refresh: 'wait' })));
    assert.notEqual(mine!.actionToken, theirs!.actionToken);
    // One project's decision token is nothing to the other.
    await assert.rejects(larkspur!.console.act(OPERATOR, { ref: '#12', action: 'apply-shaped', expected: mine!.actionToken! }), { name: 'ConsoleRefusal', message: /changed since Inspect/ });
    await heron!.console.act(OPERATOR, { ref: '#12', action: 'apply-shaped', expected: mine!.actionToken! });
    assert.deepEqual([writes(b.storeFile).map((w) => [w.kind, w.target]), writes(a.storeFile)], [[['add-labels', 12]], []]);

    await heron!.console.pause(OPERATOR, 'review', true);
    assert.deepEqual([Object.keys(readPauses('example-org/heron')), Object.keys(readPauses('example-org/larkspur'))], [['review'], []]);

    const run: RunRecord = {
      id: 'run_larkspur', taskId: 'loop-fix-pr1-a', attempt: 1, authority: { type: 'grant', id: 'g', version: 1 },
      limits: { maxAttempts: 1, maxConcurrentRuns: 1, maxPaidCallUsd: 1 }, runtime: 'claude-local', profile: 'default', actions: ['review'],
      settings: { requested: { model: 'm', effort: 'e' }, resolved: { model: 'm', effort: 'e' }, observed: { model: 'm', effort: 'e' } },
      startedAt: '2026-09-18T12:00:00Z', status: 'running', repo: 'example-org/larkspur',
    };
    saveRun(run);
    for (const act of [heron!.console.stopRun, heron!.console.redispatchRun]) {
      await assert.rejects(act(OPERATOR, run.id), { name: 'ConsoleRefusal', message: /not a run of example-org\/heron/ });
    }

    // A run that names no repository is acted on only where it is shown: with the scorecard that links it.
    const { repo: _, ...loose } = { ...run, id: 'run_loose' };
    saveRun(loose);
    for (const act of [heron!.console.stopRun, heron!.console.redispatchRun]) {
      await assert.rejects(act(OPERATOR, loose.id), { name: 'ConsoleRefusal', message: /not a run of example-org\/heron/ });
    }
    saveScorecard(card('card_loop-fix-pr1-a', { stage: 'fix', item: 'PR #1', workType: 'bug' }, { repo: 'example-org/larkspur', runIds: [loose.id] }));
    await assert.rejects(heron!.console.stopRun(OPERATOR, loose.id), /not a run of example-org\/heron/);
    const answer = await larkspur!.console.stopRun(OPERATOR, loose.id).then(() => 'stopped', (err: Error) => err.message);
    assert.doesNotMatch(answer, /not a run of/);
  });

  it('is not delayed by another project whose store never answers', async () => {
    const good = world('example-org/larkspur', 'lark');
    const stuck = world('example-org/heron', 'heron');
    const fixture = readFileSync(stuck.storeFile);
    rmSync(stuck.storeFile);
    execFileSync('mkfifo', [stuck.storeFile]);
    const [larkspur, heron] = start(await findProjects([good, stuck], none));
    try {
      assert.equal((await within(20_000, larkspur!.console.facts({ refresh: 'wait' })) as { board?: unknown }).board !== undefined, true);
      // Its thread is inside the read by now and answers nothing.
      await new Promise((done) => setTimeout(done, 1500));
      assert.equal(await within(500, heron!.console.freshness()), 'no answer');
      assert.notEqual(await within(2000, larkspur!.console.freshness()), 'no answer');
    } finally {
      // Let the blocked read finish, so the thread can be ended.
      const fd = openSync(stuck.storeFile, 'r+');
      writeFileSync(`${stuck.storeFile}.real`, fixture);
      renameSync(`${stuck.storeFile}.real`, stuck.storeFile);
      writeSync(fd, fixture);
      closeSync(fd);
    }
  });

  it('keeps how fresh an Inspect is across the thread, a saved read included', async () => {
    const w = world('example-org/larkspur', 'lark');
    const [first] = start(await findProjects([w], none));
    assert.equal((await first!.console.inspect('#12', { refresh: 'wait' })).freshness.saved, false);
    await first!.close();
    writeFileSync(w.storeFile, 'not a store');
    const [second] = start(await findProjects([w], none));
    const view = await second!.console.inspect('#12', { refresh: 'wait' });
    assert.equal(view.freshness.saved, true);
    assert.ok(view.freshness.readAt);
  });

  it('sends a run again from its thread, and a console that closes meanwhile waits and records how it ended', async () => {
    const w = world('example-org/larkspur', 'lark');
    // A `claude` for the thread to start: it answers after the time the test gives it.
    const bin = mkdtempSync(join(dir, 'bin-'));
    const wait = join(bin, 'wait-ms');
    writeFileSync(wait, '0');
    writeFileSync(join(bin, 'claude'), [
      '#!/usr/bin/env node',
      "if (process.argv[2] === 'auth') { process.stdout.write(JSON.stringify({ loggedIn: true })); process.exit(0); }",
      "if (process.argv[3] === '/usage') { process.stdout.write(JSON.stringify({ result: 'Current session: 1% used\\nCurrent week (all models): 1% used' })); process.exit(0); }",
      `setTimeout(() => process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: 'Read it.', session_id: 's', modelUsage: {} })), Number(require('node:fs').readFileSync(${JSON.stringify(wait)}, 'utf8')));`,
    ].join('\n'));
    chmodSync(join(bin, 'claude'), 0o755);
    const path = process.env['PATH'];
    process.env['PATH'] = `${bin}${delimiter}${path}`;
    try {
      const layer = createCoordinatorCommands();
      const approval = layer.approve(OPERATOR, {
        repo: 'example-org/larkspur', taskScope: 'read the README', workClass: 'ci-repair', runtime: 'claude-local', profile: 'default',
        actions: ['review'], limits: { maxAttempts: 3, maxConcurrentRuns: 1, maxPaidCallUsd: 1 },
      });
      const sent = await layer.dispatch({
        taskId: 'task_1', repo: 'example-org/larkspur', repoPath: w.repoPath, workClass: 'ci-repair', runtime: 'claude-local', profile: 'default',
        actions: ['review'], prompt: 'read the README', settings: {}, approvalId: approval.id,
        estimate: { fiveHourPercent: 1, weeklyPercent: 1, basis: 'operator-bound', uncertaintyPercent: 1, detail: 'test bound' },
      });
      assert.equal(sent.runtimeDispatched, true, JSON.stringify(sent.outcome));

      writeFileSync(wait, '2000');
      const [project] = start(await findProjects([w], none));
      const again = project!.console.redispatchRun(OPERATOR, sent.run!.id);
      let running: RunRecord | undefined;
      for (let i = 0; i < 200 && !running; i++) {
        await new Promise((done) => setTimeout(done, 50));
        running = listRuns().find((r) => r.id !== sent.run!.id && r.status === 'running');
      }
      // The thread is this process, so the run is owned, not lost, while the console is up.
      assert.deepEqual([running?.dispatchOwner?.pid, running && lostDispatcher(running)], [process.pid, false]);

      await project!.close();
      const ended = getRun(running!.id)!;
      assert.deepEqual([ended.status, ended.attempt, ended.dispatchOwner], [sent.run!.status, 2, undefined]);
      assert.equal((await again).runtimeDispatched, true);
      await assert.rejects(project!.console.view(), { name: 'ProjectUnavailable' });
    } finally {
      process.env['PATH'] = path;
    }
  });

  it('restarts a project whose thread dies, once, and then reports it', async () => {
    const [project] = start(await findProjects([world('example-org/larkspur', 'lark')], none));
    await project!.console.facts({ refresh: 'wait' });
    const first = project!.thread()!;
    const inFlight = project!.console.view({ refresh: 'wait' });
    await Promise.all([assert.rejects(inFlight, /whether an action happened is not known/), first.terminate()]);
    assert.notEqual(project!.thread(), first);
    assert.ok((await project!.console.facts({ refresh: 'wait' })).board);
    assert.equal(project!.failure(), undefined);
    await project!.thread()!.terminate();
    assert.match(project!.failure()!, /stopped twice/);
    await assert.rejects(project!.console.view(), { name: 'ProjectUnavailable' });
  });

  it('hands a project the records its board and actions can depend on, and no other repository\'s', () => {
    const run = (id: string, repo?: string) => ({ id, ...(repo ? { repo } : {}) }) as RunRecord;
    const cards = [card('card_mine', { stage: 'fix', item: '#1', workType: 'bug' }),
      card('card_theirs', { stage: 'fix', item: '#1', workType: 'bug' }, { repo: 'example-org/heron', runIds: ['run_b'] }),
      card('card_links', { stage: 'fix', item: '#1', workType: 'bug' }, { repo: 'example-org/heron', runIds: ['run_loose'] })];
    const got = recordsFor({ runs: [run('run_a', 'example-org/larkspur'), run('run_b', 'example-org/heron'), run('run_loose')], scorecards: cards }, 'example-org/larkspur');
    assert.deepEqual([got.runs.map((r) => r.id), got.scorecards.map((c) => c.id)], [['run_a', 'run_loose'], ['card_mine', 'card_links']]);
  });
});
