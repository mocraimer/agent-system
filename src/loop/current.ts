import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readJson, stateRoot } from '../core/store.js';
import { slugDir } from './context.js';

/**
 * What the loop is doing now. A pass is otherwise on disk only once it has ended,
 * and planning and setting up a run takes minutes. One record per repository,
 * replaced by rename, written by the process that holds the repository's loop lock
 * and believed only while that process does.
 *
 * `stage` is the last stage taken up. Where runs go on side by side, earlier stages
 * may still have work in them.
 */
export interface LoopCurrent {
  version: 1;
  pid: number;
  state: 'pass' | 'waiting';
  passId?: string;
  startedAt?: string;
  stage?: string;
  stageAt?: string;
  /** While waiting: when the next pass starts. */
  nextPassAt?: string;
}

export const currentPath = (slug: string): string => join(stateRoot(), 'loop', slugDir(slug), 'current.json');

let failed = false;

/**
 * Replace the record, or remove it when there is nothing to say. Never throws: a
 * reader going without is no reason to stop a pass. The first failure is logged.
 */
export function noteCurrent(slug: string, record: Omit<LoopCurrent, 'version' | 'pid'> | undefined, log: (line: string) => void = console.error): void {
  const path = currentPath(slug);
  // One name for this process, so what a failed write leaves is found again.
  const made = `${path}.${process.pid}.tmp`;
  try {
    if (record) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(made, `${JSON.stringify({ version: 1, pid: process.pid, ...record }, null, 2)}\n`, 'utf8');
      renameSync(made, path);
    } else {
      rmSync(path, { force: true });
    }
  } catch (err) {
    // A record left from before would be believed, so it goes too.
    for (const left of [made, path]) {
      try {
        rmSync(left, { force: true });
      } catch {
        // It cannot be removed either.
      }
    }
    if (!failed) log(`loop: could not note what it is doing, and goes on: ${err instanceof Error ? err.message : String(err)}`);
    failed = true;
  }
}

const TEXTS = ['passId', 'startedAt', 'stage', 'stageAt', 'nextPassAt'] as const;

/** The record of the loop `holder` runs: none when no loop holds the lock, or the record is another process's. */
export function readCurrent(slug: string, holder: number | undefined): LoopCurrent | undefined {
  if (holder === undefined) return undefined;
  let raw: unknown;
  try {
    raw = readJson<unknown>(currentPath(slug));
  } catch {
    return undefined;
  }
  if (typeof raw !== 'object' || raw === null) return undefined;
  const record = raw as Record<string, unknown>;
  if (record['version'] !== 1 || record['pid'] !== holder || (record['state'] !== 'pass' && record['state'] !== 'waiting')) return undefined;
  if (TEXTS.some((key) => record[key] !== undefined && typeof record[key] !== 'string')) return undefined;
  return record as unknown as LoopCurrent;
}
