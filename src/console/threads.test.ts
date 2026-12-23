import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** How many threads a fresh Node process has after some file work, with the pool widened first or not. Linux only: it counts /proc tasks. */
async function threads(widen: boolean): Promise<{ count: number; env: string | null }> {
  const url = JSON.stringify(new URL('./threads.js', import.meta.url).href);
  const script = `
    import { readdirSync } from 'node:fs';
    import { stat } from 'node:fs/promises';
    ${widen ? `const { widenIoPool } = await import(${url}); await widenIoPool();` : ''}
    await Promise.all(Array.from({ length: 64 }, () => stat('.')));
    console.log(JSON.stringify({ count: readdirSync('/proc/self/task').length, env: process.env.UV_THREADPOOL_SIZE ?? null }));`;
  const env = { ...process.env };
  delete env['UV_THREADPOOL_SIZE'];
  const { stdout } = await run(process.execPath, ['--input-type=module', '-e', script], { env, cwd: fileURLToPath(new URL('.', import.meta.url)) });
  return JSON.parse(stdout) as { count: number; env: string | null };
}

describe('the console I/O threads', { skip: process.platform !== 'linux' }, () => {
  it('are widened from 4 to 16 before first use, without leaving the variable for child processes', async () => {
    const [plain, wide] = await Promise.all([threads(false), threads(true)]);
    assert.equal(wide.count - plain.count, 12);
    assert.equal(wide.env, null);
  });
});
