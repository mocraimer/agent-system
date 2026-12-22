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

  windows(): WindowInput[] {
    return this.held;
  }

  /** Reads again when a policy, reading or reservation moved. */
  async refresh(): Promise<void> {
    const stamp = [policiesDir(), readingsDir(), reservationsDir()].map(fileStamp).join('|');
    if (stamp === this.stamp) return;
    const newest = new Map((await readingNames()).map((n) => [n.subscription, n.name]));
    const holding = (await this.reservations.list()).filter((r) => r.state === 'held' || r.state === 'outstanding');
    this.held = await Promise.all([...newest].sort().map(async ([subscription, name]) => {
      const reading = await this.reading(name);
      return {
        subscription,
        policy: getPolicy(subscription),
        ...(reading ? { reading } : {}),
        reservations: holding.filter((r) => r.subscriptionId === subscription),
      };
    }));
    this.stamp = stamp;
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
    if (known) return known;
    try {
      const reading = JSON.parse(await readFile(join(readingsDir(), name), 'utf8')) as UsageReading;
      if (!Array.isArray(reading?.windows)) return undefined;
      this.read.set(name, reading);
      return reading;
    } catch {
      // A reading that cannot be read draws no point; admission reports it where it matters.
      return undefined;
    }
  }
}
