import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getPolicy, policiesDir, readingsDir, reservationsDir } from '../core/admission.js';
import type { Reservation } from '../core/admission.js';
import type { UsageReading } from '../core/usage.js';
import { mapLimit } from './async.js';
import type { HistoryInput, WindowInput } from './picture.js';
import { RecordDir } from './records.js';
import { fileStamp } from './tails.js';

/**
 * What the usage windows are drawn from: admission's policies, readings and
 * reservations, shared by every repository. A reading's file is named for its
 * subscription and time, so only the files that are shown get read.
 */

const NAME = /^(.+)-(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})-(\d{3}Z)\.json$/;

interface Named { name: string; subscription: string; at: number }

async function readingNames(): Promise<Named[]> {
  const names = await readdir(readingsDir()).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return [] as string[];
    throw err;
  });
  return names.flatMap((name) => {
    const m = NAME.exec(name);
    return m ? [{ name, subscription: m[1]!, at: Date.parse(`${m[2]}:${m[3]}:${m[4]}.${m[5]}`) }] : [];
  }).sort((a, b) => a.at - b.at);
}

/** How many points a window's line carries over the whole span. */
const POINTS = 200;

export class Headroom {
  private readonly reservations = new RecordDir<Reservation>('reservation', reservationsDir());
  /** Readings never change once written. */
  private readonly read = new Map<string, UsageReading>();
  private held: WindowInput[] = [];
  private stamp: string | undefined;
  /** Readings whose files are not readings; they are written once, so they are not opened again. */
  private readonly bad = new Set<string>();
  private unread: string | undefined;

  windows(): WindowInput[] {
    return this.held;
  }

  /** What the last read had to leave out, which the windows given may be wrong without. */
  problem(): string | undefined {
    return this.unread;
  }

  /** Reads again when a policy, reading or reservation moved, or something was left out. */
  async refresh(): Promise<void> {
    const stamp = [policiesDir(), readingsDir(), reservationsDir()].map(fileStamp).join('|');
    if (stamp === this.stamp) return;
    const names = new Map<string, string[]>();
    for (const n of await readingNames()) {
      const of = names.get(n.subscription);
      if (of) of.push(n.name);
      else names.set(n.subscription, [n.name]);
    }
    const holding = (await this.reservations.list()).filter((r) => r.state === 'held' || r.state === 'outstanding');
    const problems = this.reservations.damaged()
      .map((r) => `The reservation ${r.path} cannot be read, so the room shown may be too large.`);
    const held = await Promise.all([...names].sort().map(async ([subscription, of]): Promise<WindowInput[]> => {
      let policy;
      try {
        policy = getPolicy(subscription);
      } catch (err) {
        problems.push(`The policy ${join(policiesDir(), `${subscription}.json`)} cannot be read: ${err instanceof Error ? err.message : String(err)}`);
        return [];
      }
      // The newest that can be read; what it says carries its own time.
      let reading: UsageReading | undefined;
      let skipped: string | undefined;
      for (let i = of.length - 1; i >= 0 && !reading; i--) {
        reading = await this.reading(of[i]!);
        if (!reading) skipped ??= join(readingsDir(), of[i]!);
      }
      if (!reading) problems.push(`No usage reading of ${subscription} can be read, the newest being ${skipped}.`);
      return [{
        subscription,
        policy,
        ...(reading ? { reading } : {}),
        ...(reading && skipped ? { error: `A newer reading cannot be read: ${skipped}` } : {}),
        reservations: holding.filter((r) => r.subscriptionId === subscription),
      }];
    }));
    this.held = held.flat();
    this.unread = problems.length > 0 ? problems.join(' ') : undefined;
    this.stamp = this.unread === undefined ? stamp : undefined;
  }

  /** Each subscription with the last reading of every slice of the span. */
  async history(from: number, to: number): Promise<HistoryInput['windows']> {
    await this.refresh();
    const names = (await readingNames()).filter((n) => n.at >= from && n.at <= to);
    const width = Math.max(1, (to - from) / POINTS);
    return Promise.all(this.held.map(async (window) => {
      const picked = new Map<number, string>();
      for (const n of names) if (n.subscription === window.subscription) picked.set(Math.floor((n.at - from) / width), n.name);
      const readings = await mapLimit([...picked.values()], 16, (name) => this.reading(name));
      return { ...window, readings: readings.filter((r): r is UsageReading => r !== undefined) };
    }));
  }

  private async reading(name: string): Promise<UsageReading | undefined> {
    const known = this.read.get(name);
    if (known || this.bad.has(name)) return known;
    try {
      const reading = JSON.parse(await readFile(join(readingsDir(), name), 'utf8')) as UsageReading;
      if (!Array.isArray(reading?.windows)) throw new SyntaxError('it holds no windows');
      this.read.set(name, reading);
      return reading;
    } catch (err) {
      // A reading that cannot be read draws no point. One that could not be opened is tried again.
      if (err instanceof SyntaxError) this.bad.add(name);
      return undefined;
    }
  }
}
