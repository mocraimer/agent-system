import { basename, resolve } from 'node:path';
import { Worker } from 'node:worker_threads';
import { GitRepo } from '../loop/git.js';
import { GIT_READ_LIMIT_MS } from './service.js';
import { slugDir } from '../loop/context.js';
import { listArmed } from '../loop/runner.js';
import type { ArmedLoop, DamagedArmed, ListArmed } from '../loop/runner.js';
import type { ConsoleCommands } from './commands.js';
import type { Records } from './records.js';

/**
 * The repositories one console shows, fixed when it starts: every armed one and
 * each one named. A request can only choose among them by id.
 */

export interface ProjectSource {
  repoPath: string;
  /** A fixture store standing in for this repository's GitHub. */
  storeFile?: string;
}

export interface FoundProject extends ProjectSource {
  id: string;
  name: string;
  /** `owner/name`; empty when the path could not be read as a GitHub checkout. */
  repo: string;
  error?: string;
  /** For a project that stands for a damaged record: that file, and why it cannot be read. */
  loopError?: string;
}

/** A project's console commands, across a thread boundary: plain data in and out. */
export type ProjectConsole = {
  [K in Exclude<keyof ConsoleCommands, 'start'>]:
  (...args: Parameters<ConsoleCommands[K]>) => Promise<Awaited<ReturnType<ConsoleCommands[K]>>>;
};

const METHODS = ['facts', 'freshness', 'view', 'inspect', 'steer', 'act', 'propose', 'pause', 'stopRun', 'redispatchRun', 'freezeCase'] as const;

export interface Project {
  id: string;
  name: string;
  repo: string;
  /** The checkout it was opened from. */
  repoPath: string;
  /** The damaged record this project stands for, where it is one. */
  loopError?: string;
  console: ProjectConsole;
  /** Why the project cannot be used; undefined while it can. */
  failure(): string | undefined;
  close(): Promise<void>;
}

export type WorkerStart = ProjectSource;
export type ToWorker =
  | { type: 'call'; id: number; method: (typeof METHODS)[number]; args: unknown[] }
  | { type: 'records'; id: number; value: Records }
  | { type: 'records-failed'; id: number; message: string };
export type FromWorker =
  | { type: 'ready' }
  | { type: 'failed'; message: string }
  | { type: 'records'; id: number }
  | { type: 'result'; id: number; value: unknown }
  | { type: 'error'; id: number; name: string; message: string };

const slugSafe = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'project';

/**
 * The named repositories, then the armed ones, one per repository; a named path wins over the armed one.
 * With a fixture store given, an armed repository has none: it is listed and not read, so GitHub is not asked.
 */
export async function findProjects(named: ProjectSource[], armed: (options?: ListArmed) => Promise<ArmedLoop[]> = listArmed): Promise<FoundProject[]> {
  const found = new Map<string, Omit<FoundProject, 'id'>>();
  for (const source of named) {
    const repoPath = resolve(source.repoPath);
    const project = { ...source, repoPath };
    try {
      const repo = await new GitRepo(repoPath, GIT_READ_LIMIT_MS).slug();
      found.set(repo.toLowerCase(), { ...project, repo, name: basename(repo) });
    } catch (err) {
      found.set(repoPath, { ...project, repo: '', name: basename(repoPath), error: err instanceof Error ? err.message : String(err) });
    }
  }
  const fixtures = named.some((p) => p.storeFile);
  const damaged: DamagedArmed[] = [];
  for (const loop of await armed({ damaged: (record) => damaged.push(record), gitLimitMs: GIT_READ_LIMIT_MS })) {
    if (found.has(loop.slug.toLowerCase())) continue;
    const known = loop.slug.includes('/') && loop.slug !== loop.repoPath;
    found.set(loop.slug.toLowerCase(), {
      repoPath: loop.repoPath, repo: known ? loop.slug : '', name: basename(loop.slug),
      ...(fixtures ? { error: 'Not read: a fixture store was given (--store-file) and this armed repository has none. Start without it to see the project.' }
        : known ? {} : { error: `The armed checkout ${loop.repoPath} could not be read as a GitHub repository.` }),
    });
  }
  for (const record of damaged) {
    // A project that is shown anyway says it in its loop's state; otherwise this entry is all there is of it.
    if (record.dir !== undefined && [...found.values()].some((p) => p.repo && slugDir(p.repo).toLowerCase() === record.dir!.toLowerCase())) continue;
    found.set(record.path, {
      repoPath: '', repo: '', name: record.dir ?? 'armed loop', loopError: `${record.path}: ${record.because}`,
      error: `The armed record ${record.path} cannot be read (${record.because}), so what it armed cannot be shown. Arm that repository again, or move the file aside.`,
    });
  }
  const ids = new Set<string>();
  return [...found.values()].map((project) => {
    const base = slugSafe(project.name);
    let id = base;
    for (let n = 2; ids.has(id); n++) id = `${base}-${n}`;
    ids.add(id);
    return { ...project, id };
  });
}

/** What the records of one repository's board and actions can depend on. */
export function recordsFor(records: Records, repo: string): Records {
  const loose = new Set(records.runs.filter((r) => r.repo === undefined).map((r) => r.id));
  return {
    runs: records.runs.filter((r) => r.repo === repo || r.repo === undefined),
    scorecards: records.scorecards.filter((c) => c.repo === repo || c.runIds.some((id) => loose.has(id))),
    ...(records.stale ? { stale: records.stale } : {}),
  };
}

/** Calls that change something: a closing console lets one finish, as it did when they ran in its own thread. */
const ACTIONS: ReadonlySet<(typeof METHODS)[number]> = new Set(['act', 'propose', 'pause', 'stopRun', 'redispatchRun', 'freezeCase']);

const unavailable = (message: string): Error => Object.assign(new Error(message), { name: 'ProjectUnavailable' });

const SCRIPT = new URL('./project-worker.js', import.meta.url);

/** One project in its own thread, restarted once if the thread dies. */
export class WorkerProject implements Project {
  readonly id: string;
  readonly name: string;
  readonly repo: string;
  readonly repoPath: string;
  readonly loopError?: string;
  readonly console: ProjectConsole;
  private worker: Worker | undefined;
  private broken: string | undefined;
  private lastError: string | undefined;
  private restarts = 0;
  private closed = false;
  private calls = 0;
  private readonly pending = new Map<number, { resolve(value: unknown): void; reject(err: Error): void }>();
  private readonly acting = new Set<Promise<unknown>>();

  constructor(private readonly project: FoundProject, private readonly records: () => Promise<Records>) {
    this.id = project.id;
    this.name = project.name;
    this.repo = project.repo;
    this.repoPath = project.repoPath;
    if (project.loopError !== undefined) this.loopError = project.loopError;
    this.console = Object.fromEntries(METHODS.map((method) => [method, (...args: unknown[]) => this.call(method, args)])) as unknown as ProjectConsole;
    this.broken = project.error;
    if (!this.broken) this.spawn();
  }

  failure(): string | undefined {
    return this.broken;
  }

  /** The running thread, for a test that kills it. */
  thread(): Worker | undefined {
    return this.worker;
  }

  /** A run sent again is dispatched by this thread, so ending it mid-run would leave no one to record the end. */
  async close(): Promise<void> {
    this.closed = true;
    await Promise.allSettled(this.acting);
    await this.worker?.terminate();
  }

  private spawn(): void {
    const { repoPath, storeFile } = this.project;
    const worker = new Worker(SCRIPT, { workerData: { repoPath, ...(storeFile ? { storeFile } : {}) } satisfies WorkerStart });
    this.worker = worker;
    worker.on('message', (message: FromWorker) => this.hear(worker, message));
    worker.on('error', (err: Error) => { this.lastError = err.message; });
    worker.on('exit', () => {
      if (this.worker === worker) this.worker = undefined;
      for (const call of this.pending.values()) {
        call.reject(unavailable("The project's process stopped before it answered; whether an action happened is not known. Refresh and look. "
          + 'A run it had sent reads as running until this console stops.'));
      }
      this.pending.clear();
      if (this.closed || this.broken) return;
      if (this.restarts++ === 0) this.spawn();
      else this.broken = `The project's process stopped twice${this.lastError ? `: ${this.lastError}` : ''}. Restart the console.`;
    });
  }

  private hear(worker: Worker, message: FromWorker): void {
    if (message.type === 'failed') {
      this.broken = message.message;
      void worker.terminate();
      return;
    }
    if (message.type === 'records') {
      void this.records().then(
        (all) => worker.postMessage({ type: 'records', id: message.id, value: recordsFor(all, this.repo) } satisfies ToWorker),
        (err: unknown) => worker.postMessage({ type: 'records-failed', id: message.id, message: err instanceof Error ? err.message : String(err) } satisfies ToWorker),
      );
      return;
    }
    if (message.type === 'ready') return;
    const call = this.pending.get(message.id);
    this.pending.delete(message.id);
    if (message.type === 'result') call?.resolve(message.value);
    else call?.reject(Object.assign(new Error(message.message), { name: message.name }));
  }

  private call(method: (typeof METHODS)[number], args: unknown[]): Promise<unknown> {
    const worker = this.worker;
    if (this.broken || !worker) return Promise.reject(unavailable(this.broken ?? "The project's process is not running."));
    if (this.closed) return Promise.reject(unavailable('The console is closing.'));
    const answered = new Promise((done, failed) => {
      const id = ++this.calls;
      this.pending.set(id, { resolve: done, reject: failed });
      worker.postMessage({ type: 'call', id, method, args } satisfies ToWorker);
    });
    if (ACTIONS.has(method)) {
      this.acting.add(answered);
      const ended = (): void => { this.acting.delete(answered); };
      void answered.then(ended, ended);
    }
    return answered;
  }
}
