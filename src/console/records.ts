import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { runsDir } from '../core/run.js';
import type { RunRecord } from '../core/run.js';
import { stateRoot } from '../core/store.js';
import { checkShape } from '../core/validate.js';
import { scorecardsDir } from '../eval/scorecard.js';
import type { Scorecard } from '../eval/scorecard.js';
import { mapLimit, shared } from './async.js';
import type { Shared } from './async.js';

/**
 * The coordinator's runs and scorecards as the console reads them: kept in
 * memory, and only what changed on disk is read again.
 *
 * Records are written by rename (`writeJson`), so any change to a collection
 * moves its directory's mtime. A read therefore looks at the directory first and
 * stats every file only when it moved; otherwise it stats just the records still
 * running, which are the ones something may be about to change.
 *
 * The loop and every write path keep the synchronous readers in `core/store.ts`.
 */

export interface RecordIo {
  stat(path: string): Promise<{ mtimeNs: bigint; size: bigint; ino: bigint }>;
  readdir(dir: string): Promise<string[]>;
  readFile(path: string): Promise<string>;
}

const DISK: RecordIo = {
  stat: (path) => stat(path, { bigint: true }),
  readdir: (dir) => readdir(dir),
  readFile: (path) => readFile(path, 'utf8'),
};

/** Reads in flight at once. A few more than the thread pool, so it never waits for the next name. */
const AT_ONCE = 32;

/**
 * A directory's stamp is trusted once this process has seen it unchanged for this
 * long: a write in the same tick of the file system's clock as the last one would
 * not move its mtime. Measured by this process's clock, because a mounted drive's
 * clock can be further off than the tick.
 */
const SETTLED_MS = 100;

interface Entry<T> {
  stamp: string;
  /** Undefined for a file that is not a record; kept so it is not read again until it changes. */
  value: T | undefined;
}

export class RecordDir<T> {
  private files = new Map<string, Entry<T>>();
  /** Files the last attempt could not read at all: what was read before stands, and they are tried again. */
  private readonly retry = new Set<string>();
  /** The directory's stamp at the last complete sweep, when it can be trusted to move on the next write. */
  private swept: string | undefined;
  /** The directory's last seen stamp and when it was first seen. */
  private seen: { stamp: string; at: number } | undefined;
  readonly list: Shared<T[]> = shared(() => this.scan());

  constructor(
    private readonly kind: 'run' | 'scorecard' | 'reservation',
    private readonly dir: string,
    /** Records stat'ed on every read, whether or not the directory moved. */
    private readonly live: (record: T) => boolean = () => false,
    private readonly io: RecordIo = DISK,
    private readonly now: () => number = () => performance.now(),
  ) {}

  private async scan(): Promise<T[]> {
    const at = this.now();
    const dir = await this.io.stat(this.dir).catch(absent);
    if (!dir) {
      this.files.clear();
      this.retry.clear();
      this.swept = undefined;
      return [];
    }
    const stamp = `${dir.mtimeNs}:${dir.ino}`;
    if (this.seen?.stamp !== stamp) this.seen = { stamp, at };
    let names: string[];
    if (stamp === this.swept) {
      // What may change in place: running records, and files somebody may be repairing.
      const watched = [...this.files].filter(([, f]) => f.value === undefined || this.live(f.value)).map(([name]) => name);
      names = [...new Set([...watched, ...this.retry])];
    } else {
      names = (await this.io.readdir(this.dir)).filter((n) => n.endsWith('.json'));
      const present = new Set(names);
      for (const name of this.files.keys()) if (!present.has(name)) this.files.delete(name);
      for (const name of this.retry) if (!present.has(name)) this.retry.delete(name);
    }
    await mapLimit(names, AT_ONCE, (name) => this.refresh(name));
    this.swept = at - this.seen.at > SETTLED_MS ? stamp : undefined;
    return [...this.files.keys()].sort().flatMap((name) => {
      const value = this.files.get(name)?.value;
      return value === undefined ? [] : [value];
    });
  }

  /** One bad file costs only itself: it never fails the read of the others. */
  private async refresh(name: string): Promise<void> {
    const path = join(this.dir, name);
    try {
      await this.load(name, path);
      this.retry.delete(name);
    } catch (err) {
      if (!this.retry.has(name)) console.error(`Could not read the ${this.kind} record ${path}, and will try again: ${message(err)}`);
      this.retry.add(name);
    }
  }

  private async load(name: string, path: string): Promise<void> {
    const info = await this.io.stat(path).catch(absent);
    if (!info) { this.files.delete(name); return; }
    const stamp = `${info.mtimeNs}:${info.size}:${info.ino}`;
    if (this.files.get(name)?.stamp === stamp) return;
    const text = await this.io.readFile(path).catch(absent);
    if (text === undefined) { this.files.delete(name); return; }
    let value: T | undefined;
    try {
      // Cut off, as a crash leaves a file, or without the record's shape: left out either way.
      value = checkShape<T>(this.kind, path, JSON.parse(text));
    } catch (err) {
      console.error(`Skipping unusable ${this.kind} record ${path}: ${message(err)}`);
    }
    this.files.set(name, { stamp, value });
  }
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** A file or directory that is not there is not an error; anything else is. */
const absent = (err: NodeJS.ErrnoException): undefined => {
  if (err.code === 'ENOENT') return undefined;
  throw err;
};

export interface Records {
  runs: RunRecord[];
  scorecards: Scorecard[];
}

/** One cache per state directory, shared by every store the console watches. */
const caches = new Map<string, { runs: RecordDir<RunRecord>; scorecards: RecordDir<Scorecard> }>();

export async function consoleRecords(): Promise<Records> {
  const root = stateRoot();
  let cache = caches.get(root);
  if (!cache) {
    cache = {
      runs: new RecordDir<RunRecord>('run', runsDir(), (run) => run.status === 'running'),
      scorecards: new RecordDir<Scorecard>('scorecard', scorecardsDir()),
    };
    caches.set(root, cache);
  }
  const [runs, scorecards] = await Promise.all([cache.runs.list(), cache.scorecards.list()]);
  return { runs, scorecards };
}
