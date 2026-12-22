import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { describe, it } from 'node:test';

const GUARD = resolve('scripts/test-guard/bin');
const LOADS_GUARD = '--import ./scripts/test-guard/register.mjs';

describe('no test can start a real agent CLI', () => {
  for (const name of ['pi', 'claude', 'codex']) {
    it(`finds the failing stand-in for ${name} first on PATH, here and in a child process`, () => {
      const found = (path: string): string | undefined => path.split(delimiter).map((d) => join(d, name)).find((f) => existsSync(f));
      // Looked up before it is started: without the guard, starting it would be the real one.
      assert.equal(found(process.env['PATH'] ?? ''), join(GUARD, name));
      const childPath = execFileSync(process.execPath, ['-p', 'process.env.PATH'], { encoding: 'utf8' }).trim();
      assert.equal(found(childPath), join(GUARD, name));
      const run = spawnSync(name, [], { encoding: 'utf8' });
      assert.equal(run.status, 97);
      assert.match(run.stderr, new RegExp(`a test started ${name}\\.`));
    });
  }

  it('is loaded by every command that runs tests', () => {
    const scripts = (JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: Record<string, string> }).scripts;
    const recipes = readdirSync('verification/recipes').filter((f) => f.endsWith('.md'))
      .flatMap((f) => readFileSync(join('verification/recipes', f), 'utf8').split('\n').filter((l) => l.startsWith('Run: ')).map((l) => `${f}: ${l}`));
    const testRuns = [...Object.entries(scripts).map(([name, run]) => `${name}: ${run}`), ...recipes].filter((l) => l.includes(' --test '));
    assert.ok(testRuns.length > 10, 'found the commands that run tests');
    assert.deepEqual(testRuns.filter((l) => !l.includes(`node ${LOADS_GUARD} --test `)), []);
    assert.match(readFileSync('playwright.config.mjs', 'utf8'), /^import '\.\/scripts\/test-guard\/register\.mjs';$/m);
  });
});
