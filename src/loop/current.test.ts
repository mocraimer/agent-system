import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, rmdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { setPaused } from '../console/pauses.js';
import { writeFloor } from '../core/floor.js';
import { sandbox } from '../core/testkit.js';
import type { Sandbox } from '../core/testkit.js';
import { currentPath, noteCurrent, readCurrent } from './current.js';
import type { LoopCurrent } from './current.js';
import { acquireLoopLock, runPass } from './pass.js';
import type { PassDeps } from './pass.js';
import { FakeCommands, FakeRepo, FakeStore, FIXTURE_FLOOR, fixtureRules, SHA } from './testkit.js';

const SLUG = 'example-org/larkspur';
let box: Sandbox;
beforeEach(() => { box = sandbox(); writeFloor(FIXTURE_FLOOR); });
afterEach(() => box.cleanup());

function deps(): PassDeps {
  const store = new FakeStore();
  store.addIssue({ number: 1, labels: ['effort', 'effort:home'] });
  store.addPull({ number: 20, headRefOid: SHA('current') });
  return { store, commands: new FakeCommands(), repo: new FakeRepo(), rules: fixtureRules() };
}

/** A clock a second further on each time it is asked, which also collects the record as it stands then. */
function watched(): { now: () => Date; seen: () => LoopCurrent[] } {
  let time = Date.parse('2026-09-18T12:00:00Z');
  const records = new Map<string, LoopCurrent>();
  return {
    now: () => {
      const record = readCurrent(SLUG, process.pid);
      if (record) records.set(JSON.stringify(record), record);
      return new Date(time += 1000);
    },
    seen: () => [...records.values()],
  };
}

describe('the record of what the loop is doing', () => {
  it('names the pass when it starts and each stage as it is taken up, not a paused one', async () => {
    setPaused(SLUG, 'sweep', true, 'octocat');
    const clock = watched();
    const report = await runPass({ ...deps(), now: clock.now }, { dryRun: false });
    const seen = clock.seen();
    assert.deepEqual(seen.map((r) => r.stage), [undefined, 'shape', 'assess', 'review', 'fix', 'merge', 'close', 'release', 'verify']);
    for (const record of seen) {
      assert.deepEqual([record.state, record.pid, record.passId, record.startedAt], ['pass', process.pid, report.passId, report.startedAt]);
    }
    const taken = seen.slice(1).map((r) => r.stageAt!);
    assert.deepEqual(taken, [...taken].sort());
    assert.equal(new Set(taken).size, taken.length);
  });

  it('names the improve stage when the pass takes it up', async () => {
    const clock = watched();
    await runPass({ ...deps(), now: clock.now }, { dryRun: false, stages: ['review', 'improve'] });
    assert.deepEqual(clock.seen().map((r) => r.stage), [undefined, 'review', 'improve']);
  });

  it('is not written by a dry run', async () => {
    await runPass(deps(), { dryRun: true });
    assert.equal(existsSync(currentPath(SLUG)), false);
  });

  it('changes nothing about a pass when it cannot be written, and says so once', async () => {
    const without = await runPass(deps(), { dryRun: false });
    box.cleanup();
    box = sandbox();
    writeFloor(FIXTURE_FLOOR);
    // A folder where the file goes: no rename can replace it.
    mkdirSync(currentPath(SLUG), { recursive: true });
    const lines: string[] = [];
    const report = await runPass({ ...deps(), log: (line) => lines.push(line) }, { dryRun: false });
    assert.deepEqual([report.classification, report.because, report.stages, report.faults], [without.classification, without.because, without.stages, without.faults]);
    assert.equal(lines.filter((l) => l.includes('could not note what it is doing')).length, 1);
  });

  it('is believed only from the process that holds the loop, and only in a shape it knows', () => {
    noteCurrent(SLUG, { state: 'waiting', nextPassAt: '2026-09-18T12:15:00.000Z' });
    assert.deepEqual(readCurrent(SLUG, process.pid), { version: 1, pid: process.pid, state: 'waiting', nextPassAt: '2026-09-18T12:15:00.000Z' });
    assert.equal(readCurrent(SLUG, undefined), undefined, 'the loop that wrote it is gone');
    assert.equal(readCurrent(SLUG, process.pid + 1), undefined, 'another process holds the loop now');
    mkdirSync(dirname(currentPath(SLUG)), { recursive: true });
    const holds = { version: 1, pid: process.pid, state: 'pass' };
    for (const text of ['{', 'null', JSON.stringify({ ...holds, version: 2 }), JSON.stringify({ ...holds, state: 'idle' }), JSON.stringify({ ...holds, stage: 3 })]) {
      writeFileSync(currentPath(SLUG), text);
      assert.equal(readCurrent(SLUG, process.pid), undefined, text);
    }
    noteCurrent(SLUG, undefined);
    assert.equal(existsSync(currentPath(SLUG)), false);
  });

  it('is not believed again when the next loop gets the process id of one that crashed', () => {
    noteCurrent(SLUG, { state: 'pass', passId: 'pass_before', stage: 'review' });
    const release = acquireLoopLock(SLUG);
    assert.equal(readCurrent(SLUG, process.pid), undefined);
    release();
  });

  it('leaves no record from before where a new one cannot be written, and no file half made', () => {
    const quiet = (): void => undefined;
    noteCurrent(SLUG, { state: 'waiting', nextPassAt: '2026-09-18T12:15:00.000Z' });
    // A folder where the new record is made: the write fails while the old record is there.
    const made = `${currentPath(SLUG)}.${process.pid}.tmp`;
    mkdirSync(made);
    noteCurrent(SLUG, { state: 'pass' }, quiet);
    assert.equal(existsSync(currentPath(SLUG)), false);
    rmdirSync(made);
    // A folder where the record goes: the rename fails, after the file was made.
    mkdirSync(currentPath(SLUG));
    noteCurrent(SLUG, { state: 'pass' }, quiet);
    assert.deepEqual(readdirSync(dirname(currentPath(SLUG))), ['current.json']);
  });
});
