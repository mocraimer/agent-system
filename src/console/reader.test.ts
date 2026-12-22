import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createCoordinatorCommands } from '../commands.js';
import { OPERATOR, sandbox } from '../core/testkit.js';
import type { Sandbox } from '../core/testkit.js';
import { saveScorecard } from '../eval/scorecard.js';
import { GitRepo } from '../loop/git.js';
import { loopDir } from '../loop/pass.js';
import { fixtureStoreConfig } from '../loop/testkit.js';
import { createConsoleCommands } from './commands.js';
import { FileStore } from './file-store.js';
import type { StoreFile } from './file-store.js';
import { consoleTarget } from './service.js';
import type { SnapshotSource, StoreSnapshot } from './snapshot.js';
import { card, FIXTURE_SLUG, fixtureTargetRepo, issue, proposal, snapshot, until, writeStoreFile } from './testkit.js';

/** A store read that stays pending until the test answers it. */
class Pending implements SnapshotSource {
  reads = 0;
  private waiting: Array<{ resolve(s: StoreSnapshot): void; reject(e: Error): void }> = [];
  /** The closed issue numbers each read was asked for. */
  asked: number[][] = [];

  read(referenced?: { issues: number[] }): Promise<StoreSnapshot> {
    this.reads++;
    this.asked.push(referenced?.issues ?? []);
    return new Promise((resolve, reject) => { this.waiting.push({ resolve, reject }); });
  }

  private async next() {
    await until(() => this.waiting.length > 0, 'a store read to start');
    return this.waiting.shift()!;
  }

  async answer(s: StoreSnapshot): Promise<void> { (await this.next()).resolve(s); }
  async fail(message: string): Promise<void> { (await this.next()).reject(new Error(message)); }
}

let box: Sandbox;
let dir: string;
beforeEach(() => { box = sandbox(); dir = mkdtempSync(join(tmpdir(), 'console-reader-')); });
afterEach(() => { box.cleanup(); rmSync(dir, { recursive: true, force: true }); });

const ticket = issue(1, { body: 'b', comments: [proposal('b')] });
const SAVED = snapshot({ takenAt: '2026-09-18T12:00:00Z', issues: [ticket] });

/** A console that starts with `SAVED` on disk, as a restarted one does, over a store read the test controls. */
async function restarted() {
  const { path } = fixtureTargetRepo(dir, fixtureStoreConfig());
  mkdirSync(loopDir(FIXTURE_SLUG), { recursive: true });
  writeFileSync(join(loopDir(FIXTURE_SLUG), 'console-snapshot.json'), JSON.stringify(SAVED));
  // The scorecard of a shaped ticket that was since granted: it derives a verdict once the store is read.
  saveScorecard(card('card_loop-shape-1-aa', { stage: 'shape', item: '#1', workType: 'untyped' }));
  const storePath = join(dir, 'store.json');
  writeStoreFile(storePath, SAVED);
  const source = new Pending();
  const store = new FileStore(storePath);
  const repo = new GitRepo(path);
  const c = createConsoleCommands({
    target: await consoleTarget(repo, source), store, git: repo, coordinator: createCoordinatorCommands(),
    mergeStage: () => Promise.reject(new Error('unused')),
  });
  const writes = (): StoreFile['writes'] => (JSON.parse(readFileSync(storePath, 'utf8')) as StoreFile).writes;
  return { c, source, writes };
}

/** The revision once it has moved past `from`: a read, of the store or the records, has ended. */
async function moved(c: { freshness(): { revision: number } }, from: number): Promise<number> {
  await until(() => c.freshness().revision > from, 'a read to end');
  return c.freshness().revision;
}

const GRANTED = { ...ticket, events: [{ type: 'labeled' as const, label: 'auto', actor: 'octocat', at: '2026-09-18T13:00:00Z' }] };

// docs/adr/20261222-the-console-answers-from-what-it-holds-and-decides-on-a-fresh-read.md
describe('the console answers from what it last read', () => {
  it('shows the saved board while the store is still being read, first without the records, and derives nothing from it', async () => {
    const { c, source } = await restarted();
    const first = (await c.view()).board;
    assert.deepEqual(first.items.map((i) => [i.ref, i.cards]), [['#1', []]], 'painted before the records are read');
    assert.equal(first.freshness?.readingRecords, true);
    assert.equal(first.freshness?.saved, true);
    assert.equal(first.freshness?.refreshing, true);
    assert.equal(first.freshness?.readAt, SAVED.takenAt);
    assert.ok((first.freshness?.ageSeconds ?? 0) > 0);

    const afterRecords = await moved(c, first.freshness!.revision);
    const second = (await c.view({ refresh: 'none' })).board;
    assert.deepEqual(second.items[0]!.cards, ['card_loop-shape-1-aa']);
    assert.equal(second.freshness?.readingRecords, undefined);
    assert.equal(second.freshness?.saved, true);
    assert.deepEqual(second.verdicts, []);

    await source.answer(snapshot({ takenAt: '2026-09-19T12:00:00Z', issues: [GRANTED] }));
    await moved(c, afterRecords);
    const read = (await c.view({ refresh: 'none' })).board;
    assert.equal(read.freshness?.saved, false);
    assert.equal(read.freshness?.refreshing, false);
    assert.equal(read.snapshotAt, '2026-09-19T12:00:00Z');
    assert.equal(read.verdicts.length, 1);
    assert.equal(source.reads, 1, 'answers that ask for no read start none');
  });

  it('runs one read at a time, which requests join', async () => {
    const { c, source } = await restarted();
    c.start();
    await c.view();
    await c.steer();
    await c.inspect('#1');
    assert.equal(source.reads, 1);
    const waited = c.view({ refresh: 'wait' });
    await source.answer(SAVED);
    await source.answer(snapshot({ takenAt: '2026-09-19T12:00:00Z' }));
    assert.deepEqual((await waited).board.items, [], 'a request that waits gets a read begun after it, not the one under way');
    assert.equal(source.reads, 2);
  });

  it('keeps the saved board after a failed read, marked stale, and offers no decision', async () => {
    const { c, source } = await restarted();
    await c.view();
    const offered = await c.inspect('#1', { refresh: 'none' });
    assert.ok(offered.actionToken, 'saved data not known to be stale offers a token');
    const from = c.freshness().revision;
    await source.fail('gh: HTTP 502');
    await moved(c, from);
    const board = (await c.view({ refresh: 'none' })).board;
    assert.equal(board.stale?.error, 'gh: HTTP 502');
    assert.equal(board.freshness?.error, 'gh: HTTP 502');
    assert.equal(board.freshness?.saved, true);
    assert.deepEqual(board.items.map((i) => i.ref), ['#1']);
    assert.equal((await c.inspect('#1', { refresh: 'none' })).actionToken, undefined);
  });

  it('waits for a read before acting on a token from saved data, and refuses a changed item', async () => {
    const { c, source, writes } = await restarted();
    const expected = (await c.inspect('#1', { refresh: 'none' })).actionToken!;
    assert.equal(source.reads, 0);
    const act = c.act(OPERATOR, { ref: '#1', action: 'apply-shaped', expected });
    const refused = assert.rejects(act, /changed since Inspect/);
    await source.answer(snapshot({ issues: [{ ...ticket, comments: [...ticket.comments, proposal('b')] }] }));
    await refused;
    assert.deepEqual(writes(), []);
  });

  it('asks for an item it does not hold, and stops asking for a number there is none for', async () => {
    const { c, source } = await restarted();
    const missing = assert.rejects(c.inspect('#99'), /not an item/);
    await source.answer(SAVED);
    await source.answer(SAVED);
    await missing;
    assert.ok(source.asked.at(-1)!.includes(99));
    const next = c.view({ refresh: 'wait' });
    await source.answer(SAVED);
    await next;
    assert.ok(!source.asked.at(-1)!.includes(99));
  });

  it('acts on a token from saved data when the fresh read finds the item as it was', async () => {
    const { c, source, writes } = await restarted();
    const expected = (await c.inspect('#1', { refresh: 'none' })).actionToken!;
    const act = c.act(OPERATOR, { ref: '#1', action: 'apply-shaped', expected });
    await source.answer(SAVED);
    await act;
    assert.ok(writes().length > 0);
  });
});
