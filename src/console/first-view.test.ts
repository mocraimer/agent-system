import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createCoordinatorCommands } from '../commands.js';
import { saveRun } from '../core/run.js';
import type { RunRecord } from '../core/run.js';
import { sandbox } from '../core/testkit.js';
import type { Sandbox } from '../core/testkit.js';
import { saveScorecard } from '../eval/scorecard.js';
import { GitRepo } from '../loop/git.js';
import { loopDir } from '../loop/pass.js';
import { fixtureStoreConfig } from '../loop/testkit.js';
import { createConsoleCommands } from './commands.js';
import { FileStore } from './file-store.js';
import { consoleTarget } from './service.js';
import type { StoreSnapshot } from './snapshot.js';
import { card, FIXTURE_SLUG, fixtureTargetRepo, issue, snapshot, writeStoreFile } from './testkit.js';

/**
 * The console's speed, held as behaviour: with the state of a long-lived
 * installation and a store that does not answer, the board is already there.
 */

const RUNS = 900;
const CARDS = 700;

let box: Sandbox;
let dir: string;
beforeEach(() => { box = sandbox(); dir = mkdtempSync(join(tmpdir(), 'console-first-view-')); });
afterEach(() => { box.cleanup(); rmSync(dir, { recursive: true, force: true }); });

const run = (i: number): RunRecord => ({
  id: `run_${i}`, taskId: `task-${i}`, repo: FIXTURE_SLUG, attempt: 1, authority: { type: 'grant', id: 'grant_fixture', version: 1 },
  limits: { maxAttempts: 1, maxConcurrentRuns: 1, maxPaidCallUsd: 1 }, runtime: 'claude-local', profile: 'default', actions: ['review'],
  settings: { requested: { model: 'm', effort: 'e' }, resolved: { model: 'm', effort: 'e' }, observed: { model: 'm', effort: 'e' } },
  startedAt: '2026-09-18T00:00:00Z', status: 'completed',
}) as RunRecord;

describe('the first view of a large state', () => {
  it('is answered while the store has not answered', async () => {
    const { path } = fixtureTargetRepo(dir, fixtureStoreConfig());
    const saved = snapshot({ issues: Array.from({ length: 100 }, (_, i) => issue(i + 1)) });
    mkdirSync(loopDir(FIXTURE_SLUG), { recursive: true });
    writeFileSync(join(loopDir(FIXTURE_SLUG), 'console-snapshot.json'), JSON.stringify(saved));
    for (let i = 0; i < RUNS; i++) saveRun(run(i));
    for (let i = 0; i < CARDS; i++) saveScorecard(card(`card_loop-shape-${i}`, { stage: 'shape', item: `#${(i % 100) + 1}`, workType: 'untyped' }, { runIds: [`run_${i}`] }));
    const storePath = join(dir, 'store.json');
    writeStoreFile(storePath, saved);

    let answer: ((s: StoreSnapshot) => void) | undefined;
    const source = { read: () => new Promise<StoreSnapshot>((resolve) => { answer = resolve; }) };
    const repo = new GitRepo(path);
    const c = createConsoleCommands({
      target: await consoleTarget(repo, source), store: new FileStore(storePath), git: repo,
      coordinator: createCoordinatorCommands(), mergeStage: () => Promise.reject(new Error('unused')),
    });

    c.start();
    const first = await c.view();
    assert.equal(first.board.items.length, 100);
    assert.equal(first.board.freshness?.saved, true);
    assert.equal(first.board.freshness?.refreshing, true);
    // The records follow, still without the store.
    const item = await c.inspect('#1', { refresh: 'none' });
    assert.equal(item.cards.length, CARDS / 100);
    assert.equal((await c.view({ refresh: 'none' })).board.freshness?.readingRecords, undefined);

    const from = c.freshness().revision;
    while (!answer) await new Promise((resolve) => setTimeout(resolve, 5));
    answer(saved);
    while (c.freshness().revision === from) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(c.freshness().saved, false);
  });
});
