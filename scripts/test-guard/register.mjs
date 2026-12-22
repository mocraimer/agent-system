/**
 * Puts failing stand-ins for `pi`, `claude` and `codex` first on PATH.
 *
 * Every command that runs tests loads this before them (`node --import` or the
 * Playwright config). A test that reaches a dispatch or a usage read would otherwise
 * start the machine's own CLI: a real run, on the operator's subscription. Child
 * processes, and any PATH a test builds in front of this one, inherit the stand-ins.
 */
import { delimiter, join } from 'node:path';

const bin = join(import.meta.dirname, 'bin');
const path = process.env.PATH ?? '';
if (path.split(delimiter)[0] !== bin) process.env.PATH = `${bin}${delimiter}${path}`;
