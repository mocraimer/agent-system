/**
 * Process-liveness helpers shared by the parts of the coordinator that start
 * long-running local processes and later have to ask about them.
 */
import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';

/** The kernel's id for this boot, or nothing where there is none to read. */
export function bootId(path = '/proc/sys/kernel/random/boot_id'): string | undefined {
  try {
    return /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.exec(readFileSync(path, 'utf8').trim())?.[0];
  } catch {
    return undefined;
  }
}

/** A host and, where it is known, one boot of it: what a process id is unique within. */
export interface Machine { host: string; boot?: string }

export function thisMachine(): Machine {
  const boot = bootId();
  return { host: hostname(), ...(boot !== undefined ? { boot } : {}) };
}

/** True while a process with this id exists, including one this user may not signal. */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * When a process or thread started, in the kernel's clock ticks since boot, or nothing where that cannot
 * be read. It never changes, so with the number it tells a process from a later one given the same number.
 */
export function startTicks(pid: number): number | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    // Field 22. The second field is the program's name in parentheses, which may itself hold spaces and parentheses.
    const ticks = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
    return Number.isSafeInteger(ticks) ? ticks : undefined;
  } catch {
    return undefined;
  }
}

/** A process as it is written down, to be asked about later. Older builds recorded no `startTicks`. */
export interface ProcessRecord extends Machine { pid: number; startTicks?: number }

/** What to write down about a process that runs now: this one, or one it just started. */
export function processRecord(pid = process.pid): ProcessRecord {
  const ticks = startTicks(pid);
  return { ...thisMachine(), pid, ...(ticks !== undefined ? { startTicks: ticks } : {}) };
}

/**
 * Whether a recorded process is gone whoever has its number now: it belongs to another boot than this one,
 * or what has the number started at another time. A restart of a WSL distribution numbers processes afresh
 * within one boot, so only the start shows that one. False where either side of a comparison is unknown.
 * Boots and ticks are compared and never times: a clock that is wrong after a sleep would call a live
 * process gone.
 */
export function pidReassigned(recorded: { boot?: string; pid?: number; startTicks?: number }, here: Machine = thisMachine()): boolean {
  if (recorded.boot !== undefined && here.boot !== undefined && recorded.boot !== here.boot) return true;
  if (recorded.pid === undefined || recorded.startTicks === undefined) return false;
  const now = startTicks(recorded.pid);
  return now !== undefined && now !== recorded.startTicks;
}

/**
 * Stop a process started with `detached: true` and everything it started.
 *
 * Killing only the leader leaves its children — a test runner's browsers, a
 * model CLI's tool calls — running with nobody to reap them.
 */
export function killGroup(pid: number, signal: NodeJS.Signals = 'SIGTERM'): void {
  try {
    process.kill(-pid, signal);
  } catch {
    try { process.kill(pid, signal); } catch { /* already gone */ }
  }
}
