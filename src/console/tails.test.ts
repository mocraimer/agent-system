import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { renderPassLog } from '../loop/supervisor.js';
import type { PassReport, StageReport } from '../loop/supervisor.js';
import { EventTail, parsePassLog, passesSince, recentPasses, StampedFiles } from './tails.js';

const REPO = 'example-org/larkspur';

const stage = (name: StageReport['stage'], dispatched: number): StageReport => ({
  stage: name, rung: '1 proposal', counts: { queue: dispatched, dispatched, produced: 0, blocked: 0, waiting: 0 }, notes: [],
  items: [{ ref: '#1', decision: 'dispatch', reason: 'a reason\nover two lines' }],
});

/** A pass as the loop writes it: its lines while it ran, then the block `renderPassLog` renders. */
function logged(n: number, over: Partial<PassReport> = {}): string {
  const report: PassReport = {
    passId: `pass_${n}`, repo: REPO, dryRun: false, startedAt: `2026-09-18T11:${String(n % 60).padStart(2, '0')}:00.000Z`,
    endedAt: '2026-09-18T11:59:00.000Z', classification: 'progress', because: `pass ${n} did work`,
    stages: [stage('shape', 2), stage('review', 1)], faults: [], ...over,
  };
  return `pass ${report.passId}: ${report.repo}, base dev at 01234567\nchoice shape #1: ran m·low on claude-local\n${renderPassLog(report)}\n\n`;
}

const folder = (): string => mkdtempSync(join(tmpdir(), 'agentsys-tails-'));

describe('the pass log is read back as one mark per pass', () => {
  it('counts the runs a pass started and keeps only real passes of this repository', () => {
    const text = [
      logged(1),
      logged(2, { classification: 'stalled', because: 'review stage 1 item(s) waited 3 consecutive passes' }),
      logged(3, { dryRun: true }),
      logged(4, { repo: 'example-org/other' }),
      // Cut off before its last line: a pass that is still being written.
      logged(5).split('\npass pass_5: ')[0]!,
    ].join('');
    assert.deepEqual(parsePassLog(text, REPO), [
      { id: 'pass_1', startedAt: '2026-09-18T11:01:00.000Z', started: 3, result: 'progress', because: 'pass 1 did work' },
      { id: 'pass_2', startedAt: '2026-09-18T11:02:00.000Z', started: 3, result: 'stalled', because: 'review stage 1 item(s) waited 3 consecutive passes' },
    ]);
  });

  it('takes the last passes across the rotated file, and reads again once the log moves', () => {
    const dir = folder();
    try {
      writeFileSync(join(dir, 'passes.log.1'), logged(1) + logged(2));
      writeFileSync(join(dir, 'passes.log'), logged(3));
      assert.deepEqual(recentPasses(dir, REPO, 2).map((p) => p.id), ['pass_2', 'pass_3']);
      appendFileSync(join(dir, 'passes.log'), logged(4));
      assert.deepEqual(recentPasses(dir, REPO, 2).map((p) => p.id), ['pass_3', 'pass_4']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not join the rotated file to a log too long to read whole, which would hide the gap', () => {
    const dir = folder();
    try {
      writeFileSync(join(dir, 'passes.log.1'), logged(1));
      writeFileSync(join(dir, 'passes.log'), `${logged(2)}${'  a line of a long pass\n'.repeat(60_000)}${logged(3)}`);
      assert.deepEqual(recentPasses(dir, REPO, 5).map((p) => p.id), ['pass_3']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('gives the time view every pass in its window', async () => {
    const dir = folder();
    try {
      writeFileSync(join(dir, 'passes.log.1'), logged(1));
      writeFileSync(join(dir, 'passes.log'), logged(2) + logged(3));
      const passes = await passesSince(dir, REPO, Date.parse('2026-09-18T11:02:00.000Z'));
      assert.deepEqual(passes.map((p) => p.id), ['pass_2', 'pass_3']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('a file composed from', () => {
  it('is read again only once a look finds it moved, and a read that failed is tried again', async () => {
    const dir = folder();
    try {
      const path = join(dir, 'state.json');
      writeFileSync(path, 'one');
      const files = new StampedFiles();
      let reads = 0;
      const read = (): string => { reads++; return readFileSync(path, 'utf8'); };
      assert.equal(await files.look([path]), true);
      assert.deepEqual([files.read([path], read), files.read([path], read), reads], ['one', 'one', 1]);
      assert.equal(await files.look([path]), false);
      // Replaced by rename, as the loop writes; nothing is read before a look has found it.
      writeFileSync(`${path}.new`, 'two');
      renameSync(`${path}.new`, path);
      assert.deepEqual([files.read([path], read), reads], ['one', 1]);
      assert.equal(await files.look([path]), true);
      assert.deepEqual([files.read([path], read), reads], ['two', 2]);
      assert.deepEqual([files.read([path], read, 'another holder'), reads], ['two', 3]);
      writeFileSync(path, 'three');
      await files.look([path]);
      assert.throws(() => files.read([path], () => { throw new Error('EIO'); }));
      assert.equal(files.read([path], read), 'three');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

const event = (second: number, type: string, more: object = {}): string =>
  `${JSON.stringify({ type, ...more, agentsysReceivedAt: new Date(Date.UTC(2026, 8, 18, 11, 0, second)).toISOString() })}\n`;
const call = (second: number, id: string, toolName: string, args: object): string =>
  event(second, 'tool_execution_start', { toolCallId: id, toolName, args });

describe('a Pi run is followed from the end of its event stream', () => {
  it('names the tool and at most a file or a command, never arguments or content', () => {
    const dir = folder();
    try {
      const path = join(dir, 'events.jsonl');
      writeFileSync(path, call(1, 'a', 'read', { path: '/home/someone/secret-project/sync.ts' }));
      const tail = new EventTail(path);
      assert.equal(tail.read().doing, 'reading sync.ts');
      appendFileSync(path, event(2, 'tool_execution_end', { toolCallId: 'a' })
        + call(3, 'b', 'bash', { command: 'TOKEN=abc123 /usr/bin/npm test --password hunter2' }));
      assert.equal(tail.read().doing, 'running npm');
      appendFileSync(path, event(4, 'tool_execution_end', { toolCallId: 'b' })
        + call(5, 'c', 'bash', { command: 'KEY="two words" curl https://example.test' })
        + event(6, 'tool_execution_end', { toolCallId: 'c' })
        + call(7, 'd', 'write', { path: 'notes.md', content: 'the whole file' })
        + event(8, 'tool_execution_end', { toolCallId: 'd' })
        + event(9, 'message_update', { assistantMessageEvent: { type: 'thinking_delta', delta: 'private words' } }));
      const heard = tail.read();
      assert.equal(heard.doing, 'thinking');
      assert.deepEqual(heard.steps.map((s) => s.what), ['writing notes.md', 'running a command', 'running npm', 'reading sync.ts']);
      assert.equal(heard.lastHeardAt, '2026-09-18T11:00:09.000Z');
      assert.equal(heard.whole, true);
      assert.doesNotMatch(JSON.stringify([...Object.values(heard)]), /abc123|hunter2|two words|secret-project|private words|whole file/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads a long stream from its end, says so, and keeps a half-written line for the next read', () => {
    const dir = folder();
    try {
      const path = join(dir, 'events.jsonl');
      writeFileSync(path, call(1, 'a', 'read', { path: 'old.ts' }) + event(2, 'filler', { text: 'x'.repeat(4000) })
        + call(3, 'b', 'edit', { path: 'new.ts' }));
      const tail = new EventTail(path, 1000);
      const heard = tail.read();
      assert.deepEqual(heard.steps.map((s) => s.what), ['editing new.ts']);
      assert.equal(heard.whole, false);
      const next = call(4, 'c', 'read', { path: 'later.ts' });
      appendFileSync(path, next.slice(0, 20));
      assert.equal(tail.read().steps.length, 1);
      appendFileSync(path, next.slice(20));
      assert.equal(tail.read().doing, 'reading later.ts');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
