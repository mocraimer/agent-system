import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { saveRun } from '../core/run.js';
import type { RunRecord } from '../core/run.js';
import { sandbox } from '../core/testkit.js';
import type { Sandbox } from '../core/testkit.js';
import { writeJson } from '../core/store.js';
import { consoleRecords, RecordDir } from './records.js';
import type { RecordIo } from './records.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'console-records-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

interface Run { id: string; status: string }

const run = (id: string, status = 'completed'): unknown => ({
  id, taskId: `task-${id}`, attempt: 1, authority: { type: 'grant', id: 'grant_fixture', version: 1 },
  limits: { maxAttempts: 1, maxConcurrentRuns: 1, maxPaidCallUsd: 1 }, runtime: 'claude-local', profile: 'default', actions: ['review'],
  settings: { requested: { model: 'm', effort: 'e' }, resolved: { model: 'm', effort: 'e' }, observed: { model: 'm', effort: 'e' } },
  startedAt: '2026-09-18T00:00:00Z', status,
});

/** A collection whose stats and reads are counted, by file name; the names in `failing` cannot be read. */
function counted() {
  const stats: string[] = [];
  const reads: string[] = [];
  const failing = new Set<string>();
  const name = (path: string): string => (path === dir ? '.' : path.slice(dir.length + 1));
  const io: RecordIo = {
    stat: (path) => { stats.push(name(path)); return Promise.resolve(statSync(path, { bigint: true })); },
    readdir: (path) => Promise.resolve(readdirSync(path)),
    readFile: (path) => {
      reads.push(name(path));
      if (failing.has(name(path))) return Promise.reject(Object.assign(new Error('EIO: i/o error'), { code: 'EIO' }));
      return Promise.resolve(readFileSync(path, 'utf8'));
    },
  };
  let clock = 0;
  const records = new RecordDir<Run>('run', dir, (r) => r.status === 'running', io, () => clock);
  /** Time passes on this process's clock. */
  const wait = (ms = 1_000): void => { clock += ms; };
  const read = async () => {
    stats.length = 0;
    reads.length = 0;
    const list = await records.list();
    return { ids: list.map((r) => `${r.id}:${r.status}`), stats: [...stats].sort(), reads: [...reads].sort() };
  };
  return { records, read, wait, failing };
}

/** Make the directory's last change old by the file system's clock. */
function age(): void {
  const then = new Date(Date.now() - 60_000);
  utimesSync(dir, then, then);
}

describe('the console record cache', () => {
  it('reads again only the files that changed, and drops the deleted ones', async () => {
    for (const id of ['a', 'b', 'c']) writeJson(join(dir, `${id}.json`), run(id));
    const { read } = counted();
    assert.deepEqual((await read()).reads, ['a.json', 'b.json', 'c.json']);
    assert.deepEqual((await read()).reads, []);
    writeJson(join(dir, 'b.json'), run('b', 'checks-failed'));
    rmSync(join(dir, 'c.json'));
    const after = await read();
    assert.deepEqual(after.reads, ['b.json']);
    assert.deepEqual(after.ids, ['a:completed', 'b:checks-failed']);
  });

  it('stats nothing but the directory and the running runs while the directory has not moved', async () => {
    writeJson(join(dir, 'a.json'), run('a'));
    writeJson(join(dir, 'b.json'), run('b', 'running'));
    // So the rename below moves the mtime: on the fake clock no real time passes between the writes.
    age();
    const { read, wait } = counted();
    await read();
    wait();
    await read();
    const quiet = await read();
    assert.deepEqual(quiet.stats, ['.', 'b.json']);
    assert.deepEqual(quiet.reads, []);
    // A record written in place leaves the directory alone; a running one is still seen.
    writeFileSync(join(dir, 'b.json'), JSON.stringify(run('b', 'completed')));
    assert.deepEqual((await read()).ids, ['a:completed', 'b:completed']);
    // A record renamed into place moves the directory, so everything is stat'ed again.
    writeFileSync(join(dir, 'new.tmp'), JSON.stringify(run('z')));
    renameSync(join(dir, 'new.tmp'), join(dir, 'z.json'));
    const moved = await read();
    assert.deepEqual(moved.stats, ['.', 'a.json', 'b.json', 'z.json']);
    assert.deepEqual(moved.reads, ['z.json']);
  });

  it('trusts the directory only after seeing it unchanged itself, however old the file system says its change is', async () => {
    writeJson(join(dir, 'a.json'), run('a'));
    age();
    const { read, wait } = counted();
    await read();
    wait(50);
    assert.deepEqual((await read()).stats, ['.', 'a.json'], 'seen unchanged for too short a time');
    wait(100);
    await read();
    assert.deepEqual((await read()).stats, ['.']);
  });

  it('lets concurrent callers share one read, and a later caller see what was written since it started', async () => {
    writeJson(join(dir, 'a.json'), run('a'));
    const { records, read } = counted();
    const [first, second] = [records.list(), records.list()];
    assert.equal(first, second);
    await first;
    const under = records.list();
    await Promise.resolve();
    await Promise.resolve();
    writeJson(join(dir, 'b.json'), run('b'));
    const after = records.list();
    assert.notEqual(after, under, 'a read under way may have listed the directory before the write');
    assert.deepEqual((await after).map((r) => r.id), ['a', 'b']);
    assert.deepEqual((await read()).reads, []);
  });

  it('skips a record without the shape, as the synchronous reader does, and does not read it again', async () => {
    writeJson(join(dir, 'a.json'), run('a'));
    writeJson(join(dir, 'bad.json'), { id: 'bad' });
    const { read } = counted();
    assert.deepEqual((await read()).ids, ['a:completed']);
    assert.deepEqual((await read()).reads, []);
  });

  it('leaves out a file that was cut off, says so once with its path, and takes it back when repaired', async (t) => {
    writeJson(join(dir, 'a.json'), run('a'));
    writeFileSync(join(dir, 'cut.json'), '{"id":');
    const said: string[] = [];
    t.mock.method(console, 'error', (line: string) => { said.push(line); });
    const { read, wait } = counted();
    assert.deepEqual((await read()).ids, ['a:completed']);
    wait();
    await read();
    assert.deepEqual((await read()).reads, []);
    assert.equal(said.length, 1);
    assert.ok(said[0]!.includes(join(dir, 'cut.json')), said[0]);
    // Repaired in place, so the directory does not move.
    writeFileSync(join(dir, 'cut.json'), JSON.stringify(run('cut')));
    assert.deepEqual((await read()).ids, ['a:completed', 'cut:completed']);
  });

  it('keeps what it last read of a file it cannot read now, and tries again', async (t) => {
    writeJson(join(dir, 'a.json'), run('a'));
    writeJson(join(dir, 'b.json'), run('b', 'running'));
    const said: string[] = [];
    t.mock.method(console, 'error', (line: string) => { said.push(line); });
    const { read, wait, failing } = counted();
    await read();
    failing.add('b.json');
    writeJson(join(dir, 'b.json'), run('b', 'completed'));
    assert.deepEqual((await read()).ids, ['a:completed', 'b:running']);
    wait();
    assert.deepEqual((await read()).ids, ['a:completed', 'b:running']);
    assert.equal(said.length, 1);
    failing.delete('b.json');
    assert.deepEqual((await read()).ids, ['a:completed', 'b:completed']);
  });
});

describe('the console records of a state directory', () => {
  let box: Sandbox;
  beforeEach(() => { box = sandbox(); });
  afterEach(() => { box.cleanup(); });

  it('show a run the console has just written', async () => {
    assert.deepEqual(await consoleRecords(), { runs: [], scorecards: [] });
    saveRun(run('run_a', 'running') as RunRecord);
    assert.deepEqual((await consoleRecords()).runs.map((r) => r.status), ['running']);
    saveRun(run('run_a') as RunRecord);
    assert.deepEqual((await consoleRecords()).runs.map((r) => r.status), ['completed']);
  });
});
