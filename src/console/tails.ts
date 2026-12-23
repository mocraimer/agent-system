import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { Classification } from '../loop/supervisor.js';
import type { PassMark } from './live.js';

/**
 * The two files that only grow while the loop works: its pass log, and a Pi
 * run's event stream. Both are read from the end.
 */

/** The last `max` bytes of a file from `from` on; `cut` says earlier bytes were skipped. */
function readFrom(path: string, from: number, max: number): { bytes: Buffer; end: number; cut: boolean } | undefined {
  let fd: number;
  try { fd = openSync(path, 'r'); } catch { return undefined; }
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(size < from ? 0 : from, size - max);
    const bytes = Buffer.alloc(size - start);
    const read = readSync(fd, bytes, 0, bytes.length, start);
    return { bytes: bytes.subarray(0, read), end: start + read, cut: start > (size < from ? 0 : from) };
  } finally {
    closeSync(fd);
  }
}

const stampOfStat = (s: { size: number; mtimeMs: number; ino: number }): string => `${s.size}:${s.mtimeMs}:${s.ino}`;

/** Changes whenever the file does; empty when there is none. */
export function fileStamp(path: string): string {
  try {
    return stampOfStat(statSync(path));
  } catch {
    return '';
  }
}

/**
 * Small files read where the server's thread answers, on a drive where each read is several round
 * trips: their stamps are taken without blocking it, and one is read again only when its stamp moved.
 */
export class StampedFiles {
  private readonly stamps = new Map<string, string>();
  private readonly values = new Map<string, { stamp: string; value: unknown }>();

  /** Take these files' stamps; true when one of them moved. */
  async look(paths: string[]): Promise<boolean> {
    const moved = await Promise.all(paths.map(async (path) => {
      const stamp = await stat(path).then(stampOfStat, () => '');
      const before = this.stamps.get(path);
      this.stamps.set(path, stamp);
      return before !== stamp;
    }));
    return moved.includes(true);
  }

  /** The stamp as last taken, or taken now for a file not looked at yet. */
  stamp(path: string): string {
    return this.stamps.get(path) ?? fileStamp(path);
  }

  /** What `read` made of these files, asked again only once one of them or `key` moved. A read that throws is not kept. */
  read<T>(paths: [string, ...string[]], read: () => T, key = ''): T {
    const stamp = [...paths.map((path) => this.stamp(path)), key].join('|');
    const held = this.values.get(paths[0]);
    if (held?.stamp === stamp) return held.value as T;
    const value = read();
    this.values.set(paths[0], { stamp, value });
    return value;
  }

  forget(path: string): void {
    this.stamps.delete(path);
    this.values.delete(path);
  }
}

/* ----------------------------------------------------------------- passes */

const HEADER = /^pass (\S+) (\(dry run\) )?on (\S+) started (\S+Z)$/;
const STAGE = /^== \w+ \(rung [^)]*\) queue=\d+ dispatched=(\d+) /;
const END = /^pass (\S+): (idle-empty|waiting|blocked|progress|stalled|breach) — (.*)$/;

/** Every complete, real pass of one repository in a piece of the pass log, oldest first. */
export function parsePassLog(text: string, repo: string): PassMark[] {
  const out: PassMark[] = [];
  let open: { id: string; startedAt: string; started: number } | undefined;
  for (const line of text.split('\n')) {
    const header = HEADER.exec(line);
    if (header) {
      open = !header[2] && header[3] === repo ? { id: header[1]!, startedAt: header[4]!, started: 0 } : undefined;
      continue;
    }
    if (!open) continue;
    const stage = STAGE.exec(line);
    if (stage) open.started += Number(stage[1]);
    const end = END.exec(line);
    if (end && end[1] === open.id) {
      out.push({ ...open, result: end[2] as Classification, ...(end[3] ? { because: end[3].slice(0, 300) } : {}) });
      open = undefined;
    }
  }
  return out;
}

const LOG_TAIL_BYTES = 1024 * 1024;
const recent = new Map<string, { stamp: string; passes: PassMark[] }>();

/** The last `count` passes out of `passes.log` and the file it rotated into, cached until either moves. */
export function recentPasses(dir: string, repo: string, count = 40): PassMark[] {
  const now = join(dir, 'passes.log');
  const stamp = `${fileStamp(now)}|${fileStamp(`${now}.1`)}|${count}`;
  const key = `${dir}|${repo}`;
  const cached = recent.get(key);
  if (cached?.stamp === stamp) return cached.passes;
  const tail = (path: string): { passes: PassMark[]; cut: boolean } => {
    const read = readFrom(path, 0, LOG_TAIL_BYTES);
    return { passes: parsePassLog(read?.bytes.toString('utf8') ?? '', repo), cut: read?.cut ?? false };
  };
  const current = tail(now);
  let { passes } = current;
  // Behind a part that was skipped, the rotated file's passes would seem to lead straight to these.
  if (passes.length < count && !current.cut) passes = [...tail(`${now}.1`).passes, ...passes];
  passes = passes.slice(-count);
  recent.set(key, { stamp, passes });
  return passes;
}

const whole = new Map<string, { stamp: string; passes: PassMark[] }>();

/** Every pass that started at or after `since`, for the time view; both files are read whole. */
export async function passesSince(dir: string, repo: string, since: number): Promise<PassMark[]> {
  const now = join(dir, 'passes.log');
  const stamp = `${fileStamp(now)}|${fileStamp(`${now}.1`)}`;
  const key = `${dir}|${repo}`;
  let cached = whole.get(key);
  if (cached?.stamp !== stamp) {
    const texts = await Promise.all([`${now}.1`, now].map((p) => readFile(p, 'utf8').catch(() => '')));
    cached = { stamp, passes: texts.flatMap((t) => parsePassLog(t, repo)) };
    whole.set(key, cached);
  }
  return cached.passes.filter((p) => Date.parse(p.startedAt) >= since);
}

/* -------------------------------------------------------------- pi events */

/** What a Pi run's event stream says so far. */
export interface Heard {
  lastHeardAt?: string;
  /** The current step, in a few words. */
  doing?: string;
  /** The last tool calls, newest first, at most 12. */
  steps: Array<{ at: string; what: string }>;
  /** Events per ten seconds since the epoch. */
  ticks: Map<number, number>;
  /** False when the stream was longer than the first read, so the ticks miss its start. */
  whole: boolean;
}

export const TICK_MS = 10_000;

/** A name that is safe to show: a plain word, never a sentence, a value or a path. */
const plain = (value: string): string | undefined => (/^[\w.@+-]{1,60}$/.test(value) ? value : undefined);

/** A tool call in a few words: the tool, and at most a file's base name or a command's first word. */
function step(tool: unknown, args: unknown): string {
  const name = typeof tool === 'string' ? tool : '';
  const a = (typeof args === 'object' && args !== null ? args : {}) as Record<string, unknown>;
  const file = typeof a['path'] === 'string' ? plain(basename(a['path'])) : undefined;
  const on = (verb: string): string => `${verb} ${file ?? 'a file'}`;
  switch (name) {
    case 'read': return on('reading');
    case 'write': return on('writing');
    case 'edit': return on('editing');
    case 'ls': case 'grep': case 'find': return 'searching';
    case 'bash': {
      const words = typeof a['command'] === 'string' ? a['command'].trim().split(/\s+/) : [];
      // Leading `NAME=value` words are settings, and their values may be secrets.
      const first = words.find((w) => !/^\w+=/.test(w));
      // A quoted value with spaces splits into words that are not the command.
      const command = first !== undefined && !words.slice(0, words.indexOf(first)).some((w) => /["']/.test(w)) ? plain(basename(first)) : undefined;
      return `running ${command ?? 'a command'}`;
    }
    case 'subagent': return 'starting a subagent';
    case 'get_subagent_result': return 'waiting on a subagent';
    case 'steer_subagent': return 'steering a subagent';
    case 'todo': return 'updating its list';
    default: return plain(name) ? `using ${name}` : 'using a tool';
  }
}

/** Follows one `pi-rpc-events.jsonl`: at most `max` bytes per read, from where the last one ended. */
export class EventTail {
  private offset = 0;
  private rest = Buffer.alloc(0);
  private skipLine = false;
  private readonly open = new Map<string, string>();
  private kind: string | undefined;
  private readonly heard: Heard = { steps: [], ticks: new Map(), whole: true };

  constructor(private readonly path: string, private readonly max = 1024 * 1024) {}

  read(): Heard {
    const got = readFrom(this.path, this.offset, this.max);
    if (!got) return this.heard;
    if (got.cut) {
      this.rest = Buffer.alloc(0);
      this.skipLine = true;
      this.heard.whole = false;
    }
    this.offset = got.end;
    let bytes = Buffer.concat([this.rest, got.bytes]);
    if (this.skipLine) {
      const nl = bytes.indexOf(10);
      if (nl === -1) return this.heard;
      bytes = bytes.subarray(nl + 1);
      this.skipLine = false;
    }
    const last = bytes.lastIndexOf(10);
    this.rest = Buffer.from(bytes.subarray(last + 1));
    for (const line of bytes.subarray(0, last + 1).toString('utf8').split('\n')) if (line) this.take(line);
    const tool = [...this.open.values()].pop();
    const doing = tool ?? (this.kind?.startsWith('thinking') ? 'thinking' : this.kind?.startsWith('text') ? 'writing'
      : this.kind?.startsWith('toolcall') ? 'preparing a step' : undefined);
    if (doing) this.heard.doing = doing;
    else delete this.heard.doing;
    return this.heard;
  }

  private take(line: string): void {
    let e: Record<string, unknown>;
    try { e = JSON.parse(line) as Record<string, unknown>; } catch { return; }
    const at = e?.['agentsysReceivedAt'];
    const ms = typeof at === 'string' ? Date.parse(at) : NaN;
    if (typeof at !== 'string' || Number.isNaN(ms)) return;
    this.heard.lastHeardAt = at;
    const tick = Math.floor(ms / TICK_MS);
    this.heard.ticks.set(tick, (this.heard.ticks.get(tick) ?? 0) + 1);
    if (e['type'] === 'tool_execution_start') {
      const what = step(e['toolName'], e['args']);
      this.open.set(String(e['toolCallId']), what);
      this.heard.steps = [{ at, what }, ...this.heard.steps].slice(0, 12);
    } else if (e['type'] === 'tool_execution_end') {
      this.open.delete(String(e['toolCallId']));
    } else if (e['type'] === 'message_update') {
      const kind = (e['assistantMessageEvent'] as { type?: unknown } | undefined)?.type;
      if (typeof kind === 'string') this.kind = kind;
    } else if (e['type'] === 'agent_settled') {
      this.open.clear();
      this.kind = undefined;
    }
  }
}
