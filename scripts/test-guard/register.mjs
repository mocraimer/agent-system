/**
 * Puts failing stand-ins for `pi`, `claude` and `codex` first on PATH.
 *
 * Every command that runs tests loads this before them (`node --import` or the
 * Playwright config). A test that reaches a dispatch or a usage read would otherwise
 * start the machine's own CLI: a real run, on the operator's subscription. Child
 * processes, and any PATH a test builds in front of this one, inherit the stand-ins.
 * A worker thread loads this again over its parent's PATH, already guarded, where a
 * fake the test put in front must stay in front.
 */
import { delimiter, join } from 'node:path';
import { isMainThread } from 'node:worker_threads';

const bin = join(import.meta.dirname, 'bin');
const path = process.env.PATH ?? '';
const dirs = path.split(delimiter);
if (isMainThread ? dirs[0] !== bin : !dirs.includes(bin)) process.env.PATH = `${bin}${delimiter}${path}`;
