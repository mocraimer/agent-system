import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { emptyState, renderStatus, unsentLines } from './supervisor.js';
import type { PassReport } from './supervisor.js';
import { keepUnsent, listUnsent, pruneUnsent, UNSENT_DAYS, UNSENT_FILES } from './unsent.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'agentsys-unsent-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const keep = (what: string): string => keepUnsent(dir, { what, request: ['api'], input: '{"body":"b"}' });

describe('what GitHub would not take', () => {
  it('is kept to a number of files and an age, the oldest going first', () => {
    const paths = Array.from({ length: UNSENT_FILES }, (_, i) => keep(`a comment on #${i}`));
    assert.equal(readdirSync(dir).length, UNSENT_FILES);
    const long = new Date(Date.now() - (UNSENT_DAYS + 1) * 86_400_000);
    utimesSync(paths[7]!, long, long);
    pruneUnsent(dir);
    assert.equal(readdirSync(dir).length, UNSENT_FILES - 1);
    for (let i = 0; i < 3; i++) keep('a later one');
    assert.equal(readdirSync(dir).length, UNSENT_FILES);
    assert.equal(listUnsent(dir).filter((u) => u.what === 'a later one').length, 3);
  });

  it('is named where the operator looks: how many, and the newest', () => {
    const report: PassReport = { passId: 'pass_1', repo: 'o/r', dryRun: false, startedAt: '', endedAt: '', classification: 'progress', because: 'x', stages: [], faults: [] };
    assert.doesNotMatch(renderStatus(report, emptyState('o/r'), 1, undefined, listUnsent(dir)), /Not posted/);
    assert.deepEqual(unsentLines([]), []);
    const path = keep('a comment on #5');
    const text = renderStatus(report, emptyState('o/r'), 1, undefined, listUnsent(dir));
    assert.match(text, /### Not posted\n\n- 1 text\(s\)/);
    assert.ok(text.includes(`a comment on #5: \`${path.slice(dir.length + 1)}\``));
    assert.ok(!text.includes(dir), 'the comment names no path on the operator\'s machine');
  });
});
