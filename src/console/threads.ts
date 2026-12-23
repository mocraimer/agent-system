import { stat } from 'node:fs/promises';

/** The reads of a thousand small files are bound by the threads that make them, and a slow drive makes that most of a refresh. */
const THREADS = '16';

/**
 * Give this process more file I/O threads than Node's default of 4. libuv sizes
 * the pool once, at its first use, so this goes before any asynchronous file work.
 * The variable is removed afterwards: a child process need not inherit it. A value
 * the operator set stays theirs.
 */
export async function widenIoPool(): Promise<void> {
  if (process.env['UV_THREADPOOL_SIZE'] !== undefined) return;
  process.env['UV_THREADPOOL_SIZE'] = THREADS;
  await stat('.').catch(() => undefined);
  delete process.env['UV_THREADPOOL_SIZE'];
}
