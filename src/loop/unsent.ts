import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * What the loop could not post because GitHub limited its rate, one file each: what it is,
 * the `gh` arguments and their input. A file is written before the first wait, so a process
 * killed while waiting leaves the text behind, and removed once GitHub takes it.
 */

/** The newest files kept, and for how long: enough for a person to look after a bad day, never a full disk. */
export const UNSENT_FILES = 50;
export const UNSENT_DAYS = 30;

export interface Unsent { file: string; what: string }

/** The files, oldest first; their names start with the time each was written. */
const files = (dir: string): string[] => {
  try {
    return readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
  } catch {
    return [];
  }
};

export function keepUnsent(dir: string, write: { what: string; request: string[]; input: string }): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${new Date().toISOString().replaceAll(':', '-')}-${randomUUID().slice(0, 8)}.json`);
  writeFileSync(path, JSON.stringify({ ...write, input: JSON.parse(write.input) as unknown }, null, 2), 'utf8');
  pruneUnsent(dir);
  return path;
}

export function pruneUnsent(dir: string, now = Date.now()): void {
  const kept = files(dir);
  kept.forEach((file, i) => {
    const path = join(dir, file);
    const old = (statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? now) < now - UNSENT_DAYS * 86_400_000;
    if (old || i < kept.length - UNSENT_FILES) rmSync(path, { force: true });
  });
}

export function listUnsent(dir: string): Unsent[] {
  return files(dir).map((file) => {
    try {
      return { file, what: String((JSON.parse(readFileSync(join(dir, file), 'utf8')) as { what?: unknown }).what ?? 'unknown') };
    } catch {
      return { file, what: 'unreadable' };
    }
  });
}
