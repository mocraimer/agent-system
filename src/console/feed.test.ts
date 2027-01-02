import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { thisMachine } from '../core/proc.js';
import { saveRun } from '../core/run.js';
import type { RunRecord } from '../core/run.js';
import { OPERATOR, sandbox } from '../core/testkit.js';
import type { Sandbox } from '../core/testkit.js';
import { getPolicy, savePolicy } from '../core/admission.js';
import { saveScorecard } from '../eval/scorecard.js';
import { writeJson } from '../core/store.js';
import { slugDir } from '../loop/context.js';
import { currentPath, noteCurrent } from '../loop/current.js';
import { acquireLoopLock, loopDir } from '../loop/pass.js';
import { armedPathFor, armedStatus, ArmingError, disarm, legacyArmedPath } from '../loop/runner.js';
import type { ArmedLoop } from '../loop/runner.js';
import { fixtureStoreConfig } from '../loop/testkit.js';
import { Feed } from './feed.js';
import { Headroom } from './headroom.js';
import type { FeedOptions } from './feed.js';
import type { LivePicture, LoopPicture } from './live.js';
import type { Freshness } from './reader.js';
import { findProjects, WorkerProject } from './projects.js';
import { consoleRecords } from './records.js';
import type { Records } from './records.js';
import { GIT_READ_LIMIT_MS } from './service.js';
import type { Project, ProjectConsole } from './projects.js';
import { ACCOUNT, card, fixtureTargetRepo, issue, proposal, snapshot, writeStoreFile, pull } from './testkit.js';

const REPO = 'example-org/larkspur';

let box: Sandbox;
let dir: string;
const feeds: Feed[] = [];
beforeEach(() => { box = sandbox(); dir = mkdtempSync(join(tmpdir(), 'console-feed-')); });
afterEach(async () => {
  await Promise.all(feeds.splice(0).map((f) => f.close()));
  box.cleanup();
  rmSync(dir, { recursive: true, force: true });
});

const open = (options: FeedOptions): Feed => {
  const feed = new Feed(options);
  feeds.push(feed);
  feed.start();
  return feed;
};

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
async function until<T>(read: () => T | Promise<T>, ok: (value: T) => boolean, ms = 20_000): Promise<T> {
  // The clock of a virtual machine jumps when it is set right; this one only goes on.
  const end = performance.now() + ms;
  for (;;) {
    const value = await read();
    if (ok(value)) return value;
    if (performance.now() > end) assert.fail(`not reached within ${ms} ms: ${JSON.stringify(value)}`);
    await sleep(20);
  }
}

/** A project that only notes how fresh each answer was asked to be. */
function noting(asked: string[], over: Partial<Freshness> = {}): Project & { move(next: Partial<Freshness>): void } {
  const freshness = { revision: 1, refreshing: false, saved: false, readAt: '2026-09-18T12:00:00.000Z', ...over };
  return {
    id: 'larkspur', name: 'larkspur', repo: REPO, repoPath: dir,
    console: {
      // Copies, as answers from a project's thread are.
      freshness: async () => ({ ...freshness }),
      facts: async (options) => { asked.push(options?.refresh ?? 'behind'); return { freshness: { ...freshness }, proposals: [] }; },
    } as Partial<ProjectConsole> as ProjectConsole,
    failure: () => undefined,
    close: async () => undefined,
    move: (next) => { Object.assign(freshness, next); },
  };
}

const running = (id: string, over: Partial<RunRecord> = {}): RunRecord => ({
  id, taskId: `loop-review-pr1-${id}`, attempt: 1, authority: { type: 'grant', id: 'g', version: 1 },
  limits: { maxAttempts: 1, maxConcurrentRuns: 1, maxPaidCallUsd: 1 }, runtime: 'pi-local', profile: 'default', actions: ['review'],
  settings: { requested: { model: 'm', effort: 'high' }, resolved: { model: 'm', effort: 'high' }, observed: { model: 'm', effort: 'high' } },
  startedAt: new Date(Date.now() - 60_000).toISOString(), status: 'running', repo: REPO,
  dispatchOwner: { host: (process.env['HOSTNAME'] ?? ''), pid: process.pid }, ...over,
});

describe('the live picture is kept in memory', () => {
  it('shows the first read as soon as it ends, not a watch interval later', async () => {
    const reading = noting([], { refreshing: true });
    const feed = open({ projects: [reading], watchMs: 3_600_000, armed: async () => [] });
    const state = (): { state: string; refreshing: boolean } => (feed.live() as LivePicture).projects[0]!.store;
    await until(state, (s) => s.state !== 'none', 2000);
    reading.move({ revision: 2, refreshing: false });
    await until(state, (s) => !s.refreshing, 2000);
  });

  it('answers with the time it was asked, moved or not', async () => {
    let clock = Date.parse('2026-09-18T12:00:00.000Z');
    const feed = open({ projects: [noting([])], watchMs: 20, armed: async () => [], now: () => new Date(clock) });
    const first = await until(() => feed.live() as LivePicture, (l) => l.projects[0]!.store.state === 'fresh', 5000);
    clock += 3_600_000;
    assert.deepEqual(feed.live(first.revision), { revision: first.revision, at: '2026-09-18T13:00:00.000Z', unchanged: true });
    assert.equal(feed.live().at, '2026-09-18T13:00:00.000Z');
  });

  it('sees a loop only while the process that holds it runs, in this boot', async () => {
    const feed = open({ projects: [noting([])], watchMs: 20, armed: async () => [] });
    const loop = (): LoopPicture => (feed.live() as LivePicture).projects[0]!.loop;
    const state = (): string => loop().state;
    await until(state, (s) => s === 'not-armed', 5000);
    // Another process, holding the lock and noting what it does, as a loop does.
    const holder = spawn('sleep', ['60']);
    const note = (record: object): void => writeJson(currentPath(REPO), { version: 1, pid: holder.pid, ...record });
    writeJson(join(box.root, 'locks', `loop-${slugDir(REPO)}.pid`), { ...thisMachine(), pid: holder.pid, startedAt: new Date().toISOString() });
    await until(state, (s) => s === 'between', 5000);
    note({ state: 'pass', startedAt: '2026-09-18T12:00:00.000Z', stage: 'review' });
    await until(loop, (l) => l.state === 'in-pass' && l.stagesNow.join() === 'review' && l.passStartedAt === '2026-09-18T12:00:00.000Z', 5000);
    note({ state: 'waiting', nextPassAt: '2026-09-18T12:15:00.000Z' });
    await until(loop, (l) => l.state === 'between' && l.nextPassAt === '2026-09-18T12:15:00.000Z', 5000);
    holder.kill();
    await until(state, (s) => s === 'not-armed', 5000);
  });

  it('does not take its own hold on a loop, as while it merges, for a loop that is up', async () => {
    const release = acquireLoopLock(REPO);
    const feed = open({ projects: [noting([])], watchMs: 20, armed: async () => [] });
    const project = await until(() => (feed.live() as LivePicture).projects[0]!, (p) => p.records === 'ready' && p.loop.state !== 'unknown', 5000);
    release();
    assert.equal(project.loop.state, 'not-armed');
  });

  it('answers "unchanged" for the revision a page already has, and reads no store while no page asks', async () => {
    const asked: string[] = [];
    const feed = open({ projects: [noting(asked)], watchMs: 20, storeMs: 60, watchedMs: 250, armed: async () => [] });
    await sleep(300);
    assert.deepEqual([...new Set(asked)], ['none'], 'nobody has polled');

    const first = feed.live() as LivePicture;
    assert.deepEqual(first.projects.map((p) => [p.id, p.store.state, p.records]), [['larkspur', 'fresh', 'ready']]);
    await sleep(40);
    // Time passing alone moves nothing.
    const again = feed.live(first.revision);
    assert.deepEqual([again.revision, again.unchanged], [first.revision, true]);
    await until(() => asked.filter((a) => a === 'behind').length, (n) => n >= 2);

    await sleep(400);
    const reads = asked.filter((a) => a === 'behind').length;
    await sleep(300);
    assert.equal(asked.filter((a) => a === 'behind').length, reads, 'the page stopped polling');
  });

  it('says the records are being read while a project\'s board does not have them', async () => {
    const feed = open({ projects: [noting([], { readingRecords: true })], watchMs: 20, armed: async () => [] });
    await until(() => (feed.live() as LivePicture).projects[0]!.store.state, (s) => s === 'fresh', 5000);
    assert.equal((feed.live() as LivePicture).projects[0]!.records, 'reading');
  });

  it('shows the boards while the records and the usage windows are still being read, then everything', async () => {
    const root = join(dir, 'w');
    mkdirSync(root);
    const { path } = fixtureTargetRepo(root, fixtureStoreConfig({ typeRows: ['| `type:bug` | 3 |'] }));
    const storeFile = join(root, 'store.json');
    const held = snapshot({ issues: [issue(12, { body: 'b', comments: [proposal('b')] })] });
    writeStoreFile(storeFile, held);
    // What an earlier console saved: the board that can be shown before anything is read.
    mkdirSync(loopDir(REPO), { recursive: true });
    writeFileSync(join(loopDir(REPO), 'console-snapshot.json'), JSON.stringify({ ...held, account: ACCOUNT, takenAt: new Date(Date.now() - 3_600_000).toISOString() }));
    saveRun(running('run_live', { loop: { stage: 'review', item: 'PR #1', workType: 'bug' } }));
    savePolicy({ ...getPolicy('claude-max'), applicableWindows: ['weekly'] });
    mkdirSync(join(box.root, 'usage-readings'), { recursive: true });
    writeFileSync(join(box.root, 'usage-readings', `claude-max-${new Date().toISOString().replace(/[:.]/g, '-')}.json`), JSON.stringify(
      { subscriptionId: 'claude-max', observedAt: new Date().toISOString(), source: 'fixture', windows: [{ kind: 'weekly', usedPercent: 10, vendorLabel: 'week' }] }));

    // Neither read ends until the test says so.
    let landRecords = (): void => undefined;
    let landWindows = (): void => undefined;
    const recordsHeld = new Promise<void>((resolve) => { landRecords = resolve; });
    const windowsHeld = new Promise<void>((resolve) => { landWindows = resolve; });
    const records = async (): Promise<Records> => { await recordsHeld; return consoleRecords(); };
    const real = new Headroom();
    const headroom = {
      refresh: async (): Promise<void> => { await windowsHeld; await real.refresh(); },
      windows: () => real.windows(),
      history: (from: number, to: number) => real.history(from, to),
      problem: () => real.problem(),
    };
    const [found] = await findProjects([{ repoPath: path, storeFile }], async () => []);
    const feed = open({ projects: [new WorkerProject(found!, records)], records, headroom, watchMs: 3_600_000, armed: async () => [] });
    const live = (): LivePicture => feed.live() as LivePicture;
    const shown = (l: LivePicture): unknown[] => {
      const p = l.projects[0]!;
      return [p.store.state, p.records, p.waiting?.count, p.stations.flatMap((s) => s.runs.map((r) => r.id)), l.windows.length, l.windowsReading];
    };

    const early = await until(live, (l) => l.projects[0]!.waiting?.count === 1);
    assert.deepEqual(shown(early), ['saved', 'reading', 1, [], 0, true]);
    landRecords();
    landWindows();
    const all = await until(live, (l) => l.projects[0]!.records === 'ready' && l.windowsReading === undefined
      && l.projects[0]!.store.state === 'fresh' && l.projects[0]!.stations.some((s) => s.runs.length > 0));
    assert.deepEqual(shown(all), ['fresh', 'ready', 1, ['run_live'], 1, undefined]);
    assert.notEqual(all.revision, early.revision);
  });

  it('moves its revision within five seconds of a new run record', async () => {
    const feed = open({ projects: [noting([])], armed: async () => [] });
    const before = await until(() => feed.live() as LivePicture, (p) => p.projects[0]!.records === 'ready');
    saveRun(running('run_new'));
    // Other reads of the start move the revision too, so wait for the run itself.
    const ids = (p: LivePicture): string[] => p.projects[0]!.stations.flatMap((s) => s.runs.map((r) => r.id));
    const after = await until(() => feed.live() as LivePicture, (p) => ids(p).length > 0, 5000);
    assert.deepEqual(ids(after), ['run_new']);
    assert.notEqual(after.revision, before.revision);
  });

  it('reads a project again when one of its scorecards is written over in place', async () => {
    const asked: string[] = [];
    const recorded = card('card_1', { stage: 'review', item: 'PR #1', workType: 'bug' });
    saveScorecard(recorded);
    const feed = open({ projects: [noting(asked)], armed: async () => [] });
    await until(() => feed.live() as LivePicture, (p) => p.projects[0]!.records === 'ready');
    let before = -1;
    await until(async () => { const settled = asked.length === before; before = asked.length; await sleep(300); return settled && asked.length === before; }, Boolean);
    saveScorecard({ ...recorded, blockers: ['found on a second look'] });
    await until(() => asked.length, (n) => n > before, 6000);
  });

  it('shows a project\'s own board, runs and history, through its thread', async () => {
    const root = join(dir, 'w');
    mkdirSync(root);
    const { path } = fixtureTargetRepo(root, fixtureStoreConfig({ typeRows: ['| `type:bug` | 3 |'] }));
    const storeFile = join(root, 'store.json');
    // A fork's branch carries the name it likes, so only the repository's own, into the policy's branch, is a proposal.
    const proposed = [['review-ours', true, 'main'], ['review-fork', false, 'main'], ['review-elsewhere', true, 'other']].map(
      ([name, sameRepo, baseRefName], i) => pull(41 + i, { headRefName: `improve/${name as string}`, sameRepo: sameRepo as boolean, baseRefName: baseRefName as string }));
    writeStoreFile(storeFile, snapshot({ issues: [issue(12, { body: 'b', comments: [proposal('b')] })], pulls: proposed }));
    const evidence = join(box.root, 'evidence', 'run_live');
    mkdirSync(evidence, { recursive: true });
    const event = (tool: string, file: string): string =>
      `${JSON.stringify({ type: 'tool_execution_start', toolCallId: file, toolName: tool, args: { path: file }, agentsysReceivedAt: new Date().toISOString() })}\n`;
    writeFileSync(join(evidence, 'pi-rpc-events.jsonl'), event('read', 'sync.ts'));
    writeFileSync(join(evidence, 'dispatch-request.json'), '{}');
    // Kept work is shown; a file the server would not serve is not listed.
    writeFileSync(join(evidence, 'worktree.patch'), 'diff --git a/x b/x\n');
    writeFileSync(join(evidence, 'core.bin'), 'x');
    saveRun(running('run_live', { taskId: 'loop-shape-12-a', evidenceDir: evidence, loop: { stage: 'shape', item: '#12', workType: 'bug' } }));
    saveScorecard(card('card_loop-shape-12-a', { stage: 'shape', item: '#12', workType: 'bug' }, { runIds: ['run_live'] }));
    savePolicy({ ...getPolicy('claude-max'), applicableWindows: ['weekly'] });
    mkdirSync(join(box.root, 'usage-readings'), { recursive: true });
    // A reading every 30 s for three hours: 360 files, of which about 200 are drawn.
    for (let i = 360; i > 0; i--) {
      const observedAt = new Date(Date.now() - i * 30_000).toISOString();
      writeFileSync(join(box.root, 'usage-readings', `claude-max-${observedAt.replace(/[:.]/g, '-')}.json`),
        JSON.stringify({ subscriptionId: 'claude-max', observedAt, source: 'fixture', windows: [{ kind: 'weekly', usedPercent: i % 100, vendorLabel: 'week' }] }));
    }

    const [found] = await findProjects([{ repoPath: path, storeFile }], async () => []);
    const project = new WorkerProject(found!, consoleRecords);
    const feed = open({ projects: [project], watchMs: 50, armed: async () => [] });
    const live = await until(() => feed.live() as LivePicture,
      (p) => p.projects[0]!.store.state === 'fresh' && p.windows.length > 0 && p.projects[0]!.stations.some((s) => s.runs[0]?.doing !== undefined));
    const shape = live.projects[0]!.stations[0]!;
    assert.deepEqual([shape.runs[0]!.id, shape.runs[0]!.doing, shape.runs[0]!.title], ['run_live', 'reading sync.ts', 'ticket 12']);
    assert.deepEqual(live.windows.map((w) => [w.subscription, w.kind]), [['claude-max', 'weekly']]);

    appendFileSync(join(evidence, 'pi-rpc-events.jsonl'), event('edit', 'queue.ts'));
    await until(() => feed.live() as LivePicture, (p) => p.projects[0]!.stations[0]!.runs[0]!.doing === 'editing queue.ts', 5000);

    await project.console.pause(OPERATOR, 'review', true);
    await feed.acted('larkspur');
    assert.ok((feed.live() as LivePicture).projects[0]!.stations.find((s) => s.stage === 'review')!.paused);

    const detail = (await feed.run('larkspur', 'run_live'))!;
    assert.deepEqual([detail.end, detail.files, detail.steps.map((s) => s.what)],
      ['running', ['dispatch-request.json', 'pi-rpc-events.jsonl', 'worktree.patch'], ['editing queue.ts', 'reading sync.ts']]);
    assert.equal(await feed.run('larkspur', 'run_absent'), undefined);
    assert.equal(await feed.run('heron', 'run_live'), undefined);

    const history = await feed.history(3);
    assert.deepEqual(history.projects.map((p) => [p.id, p.runs.map((r) => r.id)]), [['larkspur', ['run_live']]]);
    const points = history.windows[0]!.points;
    assert.ok(points.length > 150 && points.length <= 201, `${points.length} points`);
    assert.equal(points.at(-1)![1], 1, 'the newest reading of the last slice');

    const improve = await feed.improve();
    assert.deepEqual(improve.projects[0]!.stages.map((s) => [s.stage, s.variants[0]!.marks.map((m) => m.run)]), [['shape', ['run_live']]]);
    assert.deepEqual(improve.projects[0]!.proposals.map((o) => o.ref), ['PR #41']);
  });
});

/** A fixture checkout of `repo` and its store, holding one proposal that waits on a person. */
function world(repo = REPO): { repoPath: string; storeFile: string } {
  const root = mkdtempSync(join(dir, 'w-'));
  const { path } = fixtureTargetRepo(root, fixtureStoreConfig(), repo);
  const storeFile = join(root, 'store.json');
  writeStoreFile(storeFile, snapshot({ repo, issues: [issue(12, { body: 'b', comments: [proposal('b')] })] }));
  return { repoPath: path, storeFile };
}

/** A process that is certainly gone, on this machine. */
const gone = (): { host: string; pid: number } => ({ host: thisMachine().host, pid: spawnSync('true').pid });

describe('one record that cannot be read', () => {
  const runsShown = (p: LivePicture['projects'][number]): Array<[string, string]> =>
    p.stations.flatMap((s) => s.runs.map((r): [string, string] => [r.id, r.state]));

  it('is left out and named, and everything else is read and drawn as before', async () => {
    saveRun(running('run_live'));
    const [found] = await findProjects([world()], async () => []);
    const feed = open({ projects: [new WorkerProject(found!, consoleRecords)], watchMs: 20, armed: async () => [] });
    const project = (): LivePicture['projects'][number] => (feed.live() as LivePicture).projects[0]!;
    await until(project, (p) => p.records === 'ready' && p.store.state === 'fresh' && runsShown(p).length === 1);

    mkdirSync(join(box.root, 'scorecards'), { recursive: true });
    const cut = join(box.root, 'scorecards', 'card_broken.json');
    writeFileSync(cut, '{"id":');
    await until(project, (p) => p.damaged?.join() === cut, 5000);
    // A run written after the bad file still shows, and the board is still read.
    saveRun(running('run_next'));
    const after = await until(project, (p) => runsShown(p).length === 2, 5000);
    await feed.acted('larkspur');
    assert.deepEqual([after.records, after.recordsError, project().store.state], ['ready', undefined, 'fresh']);
    rmSync(cut);
    await until(project, (p) => p.damaged === undefined, 5000);
  });

  it('is named only on the project it belongs to, where it tells', async () => {
    const other = { ...noting([]), id: 'heron', name: 'heron', repo: 'example-org/heron' };
    mkdirSync(join(box.root, 'runs'), { recursive: true });
    const theirs = join(box.root, 'runs', 'run_theirs.json');
    writeFileSync(theirs, JSON.stringify({ id: 'run_theirs', repo: 'example-org/heron' }));
    const unowned = join(box.root, 'runs', 'run_cut.json');
    writeFileSync(unowned, '{');
    const feed = open({ projects: [noting([]), other], watchMs: 20, armed: async () => [] });
    const damaged = await until(() => (feed.live() as LivePicture).projects.map((p) => p.damaged), (d) => d[1]?.length === 2, 5000);
    assert.deepEqual(damaged, [[unowned], [unowned, theirs]]);
  });

  it('says the records failed when none can be read, and keeps the last good ones without calling a run lost', async () => {
    saveRun(running('run_live', { dispatchOwner: gone() }));
    let broken = false;
    const records = async (): Promise<Records> => {
      if (broken) throw new Error('EACCES: permission denied, scandir');
      return consoleRecords();
    };
    const [found] = await findProjects([world()], async () => []);
    const project = new WorkerProject(found!, records);
    const feed = open({ projects: [project], records, watchMs: 20, armed: async () => [] });
    const shown = (): LivePicture['projects'][number] => (feed.live() as LivePicture).projects[0]!;
    await until(shown, (p) => p.records === 'ready' && p.store.state === 'fresh' && runsShown(p)[0]?.[1] === 'lost');

    broken = true;
    const failed = await until(shown, (p) => p.records === 'failed', 5000);
    assert.equal(failed.recordsError, 'EACCES: permission denied, scandir');
    await feed.acted('larkspur');
    const read = shown();
    assert.deepEqual([read.records, read.store.state, read.store.error], ['failed', 'fresh', undefined]);
    assert.deepEqual(runsShown(read), [['run_live', 'working']]);
    assert.equal(read.waiting?.count, 1);
    await assert.rejects(project.console.act(OPERATOR, { ref: '#12', action: 'apply-shaped', expected: 'a'.repeat(64) }), /no action was taken/);

    broken = false;
    await until(shown, (p) => p.records === 'ready' && runsShown(p)[0]?.[1] === 'lost', 5000);
  });
});

describe('a loop file that cannot be read', () => {
  const file = (repo: string, name: string, text: string): string => {
    mkdirSync(loopDir(repo), { recursive: true });
    writeFileSync(join(loopDir(repo), name), text);
    return join(loopDir(repo), name);
  };
  const lastPass = { passId: 'p', startedAt: '2026-09-18T11:00:00Z', endedAt: '2026-09-18T11:01:00Z', classification: 'stalled', because: 'x', stages: [] };
  const state = JSON.stringify({ version: 1, repo: REPO, streaks: { review: 9 }, lastPass });

  for (const name of ['state.json', 'paused.json']) {
    it(`${name} costs its project the loop's state and nothing else`, async () => {
      saveRun(running('run_live'));
      file(REPO, 'passes.log', `pass p1 on ${REPO} started 2026-09-18T11:00:00Z\npass p1: progress — ok\n`);
      file(REPO, 'state.json', state);
      const heron = { ...noting([]), id: 'heron', name: 'heron', repo: 'example-org/heron' };
      const cut = file(REPO, name, '{');
      const feed = open({ projects: [noting([]), heron], watchMs: 20, armed: async () => [] });
      const [mine, theirs] = await until(() => (feed.live() as LivePicture).projects,
        (p) => p.every((x) => x.records === 'ready' && x.store.state === 'fresh'), 5000);
      assert.deepEqual([mine!.store.state, mine!.loop.state, mine!.loop.stall], ['fresh', 'unknown', undefined]);
      assert.ok(mine!.loop.error?.startsWith(`${cut}: `), mine!.loop.error);
      assert.deepEqual([mine!.passes.map((p) => p.id), mine!.stations.flatMap((s) => s.runs.map((r) => r.id))], [['p1'], ['run_live']]);
      assert.deepEqual([theirs!.loop.state, theirs!.loop.error], ['not-armed', undefined]);
      const improve = await feed.improve();
      assert.deepEqual(improve.projects.map((p) => [p.id, p.error?.startsWith(`${cut}: `) ?? false]), [['larkspur', true], ['heron', false]]);
    });
  }

  it('is not left stale by the loop: a record that cannot be replaced is removed', () => {
    noteCurrent(REPO, { state: 'waiting', nextPassAt: '2026-09-18T12:15:00.000Z' });
    mkdirSync(`${currentPath(REPO)}.${process.pid}.tmp`);
    noteCurrent(REPO, { state: 'pass' }, () => undefined);
    assert.equal(existsSync(currentPath(REPO)), false);
  });

  it('leaves the board of its project\'s thread drawn', async () => {
    file(REPO, 'state.json', '{');
    file(REPO, 'paused.json', '{');
    const [found] = await findProjects([world()], async () => []);
    const feed = open({ projects: [new WorkerProject(found!, consoleRecords)], watchMs: 20, armed: async () => [] });
    const project = await until(() => (feed.live() as LivePicture).projects[0]!, (p) => p.store.state !== 'none' && !p.store.refreshing && p.records === 'ready');
    assert.deepEqual([project.store.state, project.store.error, project.waiting?.count, project.loop.state], ['fresh', undefined, 1, 'unknown']);
  });
});

describe('an armed record that cannot be read, or whose checkout git cannot read in time', () => {
  const put = (path: string, text: string): string => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    return path;
  };
  const projects = (feed: Feed): LivePicture['projects'] => (feed.live() as LivePicture).projects;

  it('says so on the project it armed, not on one armed by its own record, and never calls it not armed', async () => {
    const mine = put(armedPathFor(REPO), '');
    put(armedPathFor('example-org/heron'), JSON.stringify({ repoPath: '/x', intervalSeconds: 900, slug: 'example-org/heron' }));
    const others = ['heron', 'stork'].map((name) => ({ ...noting([]), id: name, name, repo: `example-org/${name}`, repoPath: join(dir, name) }));
    const feed = open({ projects: [noting([]), ...others], watchMs: 20 });
    const loops = (): Array<[string, string | undefined]> => projects(feed).map((p) => [p.loop.state, p.loop.error?.split(': ')[0]]);
    await until(loops, (l) => l.join() === [['unknown', mine], ['off', undefined], ['not-armed', undefined]].join(), 5000);
    // The older build's one record may be what armed anything that has none of its own.
    const legacy = put(legacyArmedPath(), '{');
    await until(loops, (l) => l.join() === [['unknown', mine], ['off', undefined], ['unknown', legacy]].join(), 5000);
  });

  it('still opens the named project, and shows a damaged record with no project of its own as one that is broken', async () => {
    const legacy = put(legacyArmedPath(), '{');
    const lone = put(armedPathFor('example-org/heron'), '{');
    const found = await findProjects([world()]);
    assert.deepEqual(found.map((p) => [p.name, p.repo, p.error === undefined]),
      [['larkspur', REPO, true], ['armed loop', '', false], ['example-org_heron', '', false]]);
    assert.ok(found[1]!.error!.includes(legacy) && found[2]!.error!.includes(lone));
    // Arming and disarming must not take it for "not armed".
    await assert.rejects(disarm(), (err: Error) => err instanceof ArmingError && err.message.includes(legacy) && /Nothing was changed/.test(err.message));
    assert.match((await armedStatus()).join('\n'), /armed\.json cannot be read[\s\S]*armed\.json cannot be read/);
  });

  it('calls the loop of a project that stands for a damaged record unknown, and names the file', async () => {
    const lone = put(armedPathFor('example-org/heron'), '{');
    const found = await findProjects([{ repoPath: join(dir, 'nowhere') }]);
    const feed = open({ projects: found.map((f) => new WorkerProject(f, consoleRecords)), watchMs: 20 });
    const loops = projects(feed).map((p) => [p.name, p.loop.state, p.loop.error?.split(': ')[0], p.waiting]);
    assert.deepEqual(loops, [['nowhere', 'unknown', join(dir, 'nowhere'), undefined], ['example-org_heron', 'unknown', lone, undefined]]);
  });

  it('draws the picture without waiting for git, and gives git a limit', async () => {
    const asked: Array<number | undefined> = [];
    let answer = (): void => undefined;
    const hung = new Promise<ArmedLoop[]>((done) => { answer = () => done([]); });
    const feed = open({ projects: [noting([])], watchMs: 20, armed: (options) => { asked.push(options?.gitLimitMs); return hung; } });
    await until(() => projects(feed)[0]!, (p) => p.records === 'ready' && p.store.state === 'fresh', 5000);
    assert.deepEqual([projects(feed)[0]!.loop.state, asked], ['unknown', [GIT_READ_LIMIT_MS]]);
    saveRun(running('run_new'));
    await until(() => projects(feed)[0]!.stations.flatMap((s) => s.runs), (r) => r.length === 1, 5000);
    answer();
    await until(() => projects(feed)[0]!.loop.state, (s) => s === 'not-armed', 5000);
  });
});

describe('a usage file that cannot be read', () => {
  const readingAt = (observedAt: string, text?: string): string => {
    mkdirSync(join(box.root, 'usage-readings'), { recursive: true });
    const path = join(box.root, 'usage-readings', `claude-max-${observedAt.replace(/[:.]/g, '-')}.json`);
    writeFileSync(path, text ?? JSON.stringify({ subscriptionId: 'claude-max', observedAt, source: 'fixture', windows: [{ kind: 'weekly', usedPercent: 97, vendorLabel: 'week' }] }));
    return path;
  };
  const weekly = (): void => { savePolicy({ ...getPolicy('claude-max'), applicableWindows: ['weekly'] }); };
  const picture = (feed: Feed): LivePicture => feed.live() as LivePicture;
  const before = new Date(Date.now() - 300_000).toISOString();

  it('gives the older reading with its own time where the newest is cut off', async () => {
    weekly();
    readingAt(before);
    const cut = readingAt(new Date().toISOString(), '');
    const feed = open({ projects: [noting([])], watchMs: 20, armed: async () => [] });
    const shown = await until(() => picture(feed), (l) => l.windows.length === 1, 5000);
    assert.deepEqual([shown.windows[0]!.usedPercent, shown.windows[0]!.readAt, shown.windows[0]!.error, shown.windowsError],
      [97, before, `A newer reading cannot be read: ${cut}`, undefined]);
  });

  for (const what of ['policies', 'reservations']) {
    it(`${what}: says the windows could not be read, once, and is not reading for ever`, async (t) => {
      const said: string[] = [];
      t.mock.method(console, 'error', (line: string) => { said.push(line); });
      weekly();
      readingAt(before);
      const dirOf = join(box.root, what);
      mkdirSync(dirOf, { recursive: true });
      const cut = join(dirOf, what === 'policies' ? 'claude-max.json' : 'res_cut.json');
      writeFileSync(cut, '{');
      const feed = open({ projects: [noting([])], watchMs: 20, armed: async () => [] });
      const shown = await until(() => picture(feed), (l) => l.windowsError !== undefined, 5000);
      assert.ok(shown.windowsError!.includes(cut), shown.windowsError);
      await sleep(200);
      assert.deepEqual([picture(feed).windowsReading, picture(feed).windows.length], [undefined, what === 'policies' ? 0 : 1]);
      assert.equal(said.filter((l) => l.startsWith('The usage windows could not be read')).length, 1);
      assert.equal((await feed.history(1)).projects.length, 1);
      rmSync(cut);
      if (what === 'policies') weekly();
      await until(() => picture(feed), (l) => l.windowsError === undefined && l.windows.length === 1, 5000);
    });
  }
});

describe('a project whose store has never been read', () => {
  it('has no board, so it counts neither what waits nor what is off the line', async () => {
    const source = world();
    const good = readFileSync(source.storeFile);
    const [found] = await findProjects([source], async () => []);
    writeFileSync(source.storeFile, '{');
    const feed = open({ projects: [new WorkerProject(found!, consoleRecords)], watchMs: 20, storeMs: 100, armed: async () => [] });
    const project = (): LivePicture['projects'][number] => (feed.live() as LivePicture).projects[0]!;
    const failed = await until(project, (p) => p.store.state === 'failed' && p.records === 'ready');
    assert.deepEqual([failed.waiting, failed.offTheLine, failed.store.readAt], [undefined, undefined, undefined]);
    // The stop line comes from the base branch, which was read.
    assert.ok(failed.stopAfter);
    writeFileSync(source.storeFile, good);
    await until(project, (p) => p.waiting?.count === 1, 10_000);
  });
});
