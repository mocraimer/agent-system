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

/**
 * Whether a process recorded with `boot` belongs to another boot than this one, so it is gone whoever
 * has its number now. False where either boot is unknown. Boots are compared and never times: a clock
 * that is wrong after a sleep would call a live process gone.
 */
export function otherBoot(recorded: { boot?: string }, here: Machine = thisMachine()): boolean {
  return recorded.boot !== undefined && here.boot !== undefined && recorded.boot !== here.boot;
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
