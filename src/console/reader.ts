import { shared } from './async.js';
import type { SnapshotRead } from './snapshot.js';

/**
 * One store's board inputs, kept between requests, so a request is answered at
 * once from what was last read while a new read runs behind it.
 *
 * It owns what was read, the read under way, and the revision a page polls. It
 * knows nothing of git or GitHub — its source does — so one console can hold one
 * per store.
 */

/** `behind`: answer now and read behind it. `wait`: answer from a read that starts after the request. `none`: answer now, read nothing. */
export type Refresh = 'behind' | 'wait' | 'none';

export interface Freshness {
  /** Moves whenever an answer would differ from the last one: a read ended. */
  revision: number;
  refreshing: boolean;
  /** No read of this process has succeeded, so what is shown was saved by an earlier one. */
  saved: boolean;
  /** When the snapshot shown was taken, and its age; absent when there is none. */
  readAt?: string;
  ageSeconds?: number;
  /** The last read's failure. */
  error?: string;
  /** The coordinator's runs and scorecards are not read yet, so the board has none. */
  readingRecords?: boolean;
}

export interface BoardSource<T> {
  /** What an earlier run of the console saved, from disk alone; undefined when there is nothing. */
  saved(): Promise<T | undefined>;
  /** A new read. */
  load(): Promise<T>;
}

export class BoardReader<T extends { read: SnapshotRead }> {
  private held: T | undefined;
  private disk: T | undefined;
  private failed: SnapshotRead['stale'];
  private succeeded = false;
  private revision = 0;
  private readonly load = shared(() => this.run());

  constructor(private readonly source: BoardSource<T>, private readonly now: () => Date = () => new Date()) {}

  /** A read that starts after this call. Rejects when the source does; the failure is kept for later answers too. */
  refresh(): Promise<T> {
    return this.load();
  }

  /** Start a read unless one is under way or about to be. */
  behind(): void {
    if (!this.load.pending()) void this.load().catch(() => undefined);
  }

  /** Something a page shows changed without a read of the store. */
  moved(): void {
    this.revision++;
  }

  /**
   * The inputs to answer with and how fresh they are, taken at one instant. With
   * nothing read or saved there is nothing to answer with, so it waits.
   */
  async answer(refresh: Refresh): Promise<{ inputs: T; freshness: Freshness }> {
    let failure: unknown;
    if (refresh === 'wait') await this.refresh().catch((err: unknown) => { failure = err; });
    else if (refresh === 'behind') this.behind();
    await this.fromDisk();
    if (!this.held && !this.disk) {
      if (failure !== undefined) throw failure;
      await (this.load.pending() ?? this.refresh());
    }
    return this.current();
  }

  /** What is held or saved, as `answer` would give it, without ever starting a read; undefined with neither. */
  async peek(): Promise<{ inputs: T; freshness: Freshness } | undefined> {
    await this.fromDisk();
    return this.held ?? this.disk ? this.current() : undefined;
  }

  private async fromDisk(): Promise<void> {
    if (!this.held && !this.disk) this.disk = await this.source.saved().catch(() => undefined);
  }

  private current(): { inputs: T; freshness: Freshness } {
    const inputs = (this.held ?? this.disk)!;
    // A read that failed leaves the older inputs marked stale: they are not the latest.
    const stale = this.failed ? { ...this.failed, ...this.age(inputs) } : undefined;
    return {
      inputs: stale ? { ...inputs, read: { ...(inputs.read.snapshot ? { snapshot: inputs.read.snapshot } : {}), stale } } : inputs,
      freshness: this.freshness(),
    };
  }

  freshness(): Freshness {
    const inputs = this.held ?? this.disk;
    const snapshot = inputs?.read.snapshot;
    return {
      revision: this.revision,
      refreshing: this.load.pending() !== undefined,
      saved: !this.succeeded,
      ...(snapshot ? { readAt: snapshot.takenAt, ...this.age(inputs) } : {}),
      ...(this.failed ? { error: this.failed.error } : {}),
    };
  }

  private age(inputs: T | undefined): { ageSeconds?: number } {
    const taken = inputs?.read.snapshot?.takenAt;
    return taken ? { ageSeconds: Math.max(0, Math.round((this.now().getTime() - Date.parse(taken)) / 1000)) } : {};
  }

  private async run(): Promise<T> {
    try {
      const inputs = await this.source.load();
      this.held = inputs;
      this.failed = inputs.read.stale;
      this.succeeded ||= !inputs.read.stale;
      return inputs;
    } catch (err) {
      this.failed = { error: err instanceof Error ? err.message : String(err), failedAt: this.now().toISOString() };
      throw err;
    } finally {
      this.revision++;
    }
  }
}
