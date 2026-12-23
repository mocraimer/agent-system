import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { lostDispatcher } from '../core/run.js';
import type { RunRecord } from '../core/run.js';
import { digest, stateRoot } from '../core/store.js';
import { currentPath, readCurrent } from '../loop/current.js';
import { alive } from '../core/proc.js';
import { loopDir, lockPath, loopHolder, readState } from '../loop/pass.js';
import { slugDir } from '../loop/context.js';
import { legacyArmedPath, listArmed } from '../loop/runner.js';
import type { ArmedLoop, DamagedArmed, ListArmed } from '../loop/runner.js';
import { Headroom } from './headroom.js';
import type { HistoryPicture, ImprovePicture, LiveAnswer, LivePicture, ProjectPicture, RunDetail, StoreFreshness } from './live.js';
import { readPauses } from './pauses.js';
import { historyPicture, improvePicture, projectPicture, runDetail, usualTimes, windowPictures } from './picture.js';
import type { RunFact, UsualTimes } from './picture.js';
import type { ProjectFacts } from './commands.js';
import type { Project } from './projects.js';
import type { Freshness } from './reader.js';
import { consoleRecords } from './records.js';
import type { Records } from './records.js';
import { GIT_READ_LIMIT_MS } from './service.js';
import { EventTail, passesSince, recentPasses, StampedFiles } from './tails.js';

/** How often, and for how long at most (30 s), the console looks while its first reads run. */
const OPENING = { everyMs: 200, looks: 150 };

/**
 * The live picture, kept in memory and composed again as its inputs move. Local
 * files are looked at every couple of seconds; a store is read only while a page
 * is looking, and after an action.
 */

export interface FeedOptions {
  projects: Project[];
  records?: () => Promise<Records>;
  headroom?: Pick<Headroom, 'refresh' | 'windows' | 'history' | 'problem'>;
  armed?: (options?: ListArmed) => Promise<ArmedLoop[]>;
  now?: () => Date;
  watchMs?: number;
  /** How often a store is read while a page polls. */
  storeMs?: number;
  /** How long after a poll a page still counts as looking. */
  watchedMs?: number;
}

interface Held {
  project: Project;
  freshness?: Freshness;
  facts?: ProjectFacts;
  /** What the facts were built over; they are fetched again when it moves. */
  key?: string;
  error?: string;
  busy: boolean;
  lastStore: number;
}

const describe = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * One project's loop files, each read on its own: one that cannot be read costs only what it says,
 * and `failure` names the first such, so nothing is taken from its being absent.
 */
function loopFiles(repo: string): { read<T>(file: () => T, path?: string): T | undefined; failure(): { error?: string } } {
  let error: string | undefined;
  return {
    read(file, path) {
      try {
        return file();
      } catch (err) {
        error ??= path ? `${join(loopDir(repo), path)}: ${describe(err)}` : describe(err);
        return undefined;
      }
    },
    failure: () => (error === undefined ? {} : { error }),
  };
}

const evidenceDir = (run: RunRecord): string => run.evidenceDir ?? join(stateRoot(), 'evidence', run.id);
/** A file of a run's evidence folder that the console lists and serves: a plain name of a kind it shows as text. */
export const viewableEvidence = (name: string): boolean => /^\w[\w.-]*\.(json|jsonl|log|txt|md|csv|patch)$/i.test(name);
const eventsFile = (run: RunRecord): string => join(evidenceDir(run), 'pi-rpc-events.jsonl');
const same = <T>(a: T[], b: T[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

export class Feed {
  private readonly held: Held[];
  private readonly headroom: NonNullable<FeedOptions['headroom']>;
  private headroomReady = false;
  private windowsError: string | undefined;
  /** Reads in flight, each shared by the looks that come while it runs. */
  private readonly reading = new Map<'records' | 'headroom', Promise<void>>();
  private readonly tails = new Map<string, EventTail>();
  /** What composing reads: the loop's small files and the events of the runs in flight. */
  private readonly files = new StampedFiles();
  private readonly options: Required<Omit<FeedOptions, 'projects' | 'headroom'>>;
  private records: Records = { runs: [], scorecards: [] };
  /** Counts the reads that found a run or a scorecard added, removed or written over. */
  private recordsRevision = 0;
  private recordsReady = false;
  private recordsError: string | undefined;
  private usual = new Map<string, UsualTimes>();
  private armed: ArmedLoop[] = [];
  private armedDamaged: DamagedArmed[] = [];
  private armedRead = false;
  private armedStamp: string | undefined;
  private readingArmed: Promise<void> | undefined;
  private current: LivePicture;
  private polled = 0;
  private timer: NodeJS.Timeout | undefined;
  private ticking: Promise<void> | undefined;

  constructor({ projects, headroom = new Headroom(), ...options }: FeedOptions) {
    this.headroom = headroom;
    this.options = {
      records: consoleRecords, armed: listArmed, now: () => new Date(), watchMs: 2000, storeMs: 60_000, watchedMs: 120_000, ...options,
    };
    // Each project reads its store once as it starts.
    const started = this.options.now().getTime();
    this.held = projects.map((project) => ({ project, busy: false, lastStore: started }));
    this.current = { revision: '', at: '', projects: [], windows: [] };
    this.compose();
  }

  start(): void {
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.options.watchMs);
    this.timer.unref();
    // The first reads end at any moment: look often until they have, so a start is not a watch interval late.
    let looks = OPENING.looks;
    const opening = setInterval(() => {
      if (this.timer && !this.opened() && looks-- > 0) void this.tick();
      else clearInterval(opening);
    }, OPENING.everyMs);
    opening.unref();
  }

  /** The records and the usage windows have been read, and so has every project that can be. */
  private opened(): boolean {
    const failed = this.recordsError !== undefined;
    return (this.recordsReady || failed) && this.headroomReady && this.held.every((h) => h.project.failure() !== undefined
      || (h.freshness !== undefined && !h.freshness.refreshing && (failed || !h.freshness.readingRecords)));
  }

  async close(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    await Promise.all(this.held.map((h) => h.project.close()));
  }

  /** How many projects the console knows. */
  get size(): number {
    return this.held.length;
  }

  project(id: string): Project | undefined {
    return this.held.find((h) => h.project.id === id)?.project;
  }

  /** Answered from memory, at the time of asking: the page counts every age from `at`. */
  live(since?: string): LiveAnswer {
    const now = this.options.now();
    this.polled = now.getTime();
    const { revision } = this.current;
    const at = now.toISOString();
    return since === revision ? { revision, at, unchanged: true } : { ...this.current, at };
  }

  /** An action was taken through this project: read its store again now. */
  async acted(id: string): Promise<void> {
    const held = this.held.find((h) => h.project.id === id);
    if (!held) return;
    this.compose();
    held.lastStore = this.options.now().getTime();
    try {
      held.facts = await held.project.console.facts({ refresh: 'wait' });
      held.freshness = held.facts.freshness;
    } catch (err) {
      held.error = describe(err);
    }
    // The action may have written one of the files, a pause among them.
    await this.files.look(this.filesOf(held.project));
    this.compose();
  }

  async history(hours: number): Promise<HistoryPicture> {
    await this.readRecords();
    const to = this.options.now().getTime();
    const from = to - hours * 3_600_000;
    const projects = await Promise.all(this.held.filter((h) => h.project.repo).map(async ({ project }) => ({
      id: project.id,
      runs: this.runsOf(project.repo).map((run) => ({ run, lost: this.lost(run) })),
      stopped: this.stopped(project.repo),
      passes: await passesSince(loopDir(project.repo), project.repo, from),
    })));
    // What cannot be read of the windows costs the runs and passes nothing.
    const windows = await this.headroom.history(from, to).catch(() => []);
    return historyPicture({ from, to, projects, windows });
  }

  async improve(): Promise<ImprovePicture> {
    await this.readRecords();
    const runs = new Map(this.records.runs.map((r) => [r.id, r]));
    const lost = new Set(this.records.runs.filter((r) => this.lost(r)).map((r) => r.id));
    return improvePicture(this.held.filter((h) => h.project.repo).map(({ project, facts }) => {
      const files = loopFiles(project.repo);
      const paused = files.read(() => readPauses(project.repo), 'paused.json')?.['improve'];
      const lastAt = files.read(() => readState(project.repo).lastImprove, 'state.json');
      return {
        id: project.id,
        repo: project.repo,
        cards: this.records.scorecards.filter((c) => c.repo === project.repo),
        runs,
        lost,
        verdicts: facts?.board?.verdicts ?? [],
        ...(facts?.policy ? { policy: facts.policy } : {}),
        pulls: facts?.proposals ?? [],
        ...(paused ? { paused } : {}),
        ...(lastAt ? { lastAt } : {}),
        ...files.failure(),
      };
    }));
  }

  /** One run of one project; undefined for a run the project does not own. */
  async run(id: string, runId: string): Promise<RunDetail | undefined> {
    const held = this.held.find((h) => h.project.id === id);
    if (!held?.project.repo) return undefined;
    await this.readRecords();
    const run = this.runsOf(held.project.repo).find((r) => r.id === runId);
    if (!run) return undefined;
    let files: string[] = [];
    try {
      files = readdirSync(evidenceDir(run), { withFileTypes: true }).filter((e) => e.isFile() && viewableEvidence(e.name)).map((e) => e.name).sort();
    } catch {
      // A run without an evidence folder has no files to list.
    }
    const heard = run.runtime === 'pi-local' ? (this.tails.get(run.id) ?? new EventTail(eventsFile(run))).read() : undefined;
    return runDetail(
      { run, lost: this.lost(run), ...(heard ? { heard } : {}) },
      {
        titles: new Map(held.facts?.board?.items.map((i) => [i.ref, i.title]) ?? []),
        usual: this.usualOf(held.project.repo),
        stopped: this.stopped(held.project.repo),
        files,
        now: this.options.now(),
      },
    );
  }

  /** Look at everything once. Concurrent calls share one look. */
  tick(): Promise<void> {
    this.ticking ??= this.look().finally(() => { this.ticking = undefined; });
    return this.ticking;
  }

  private async look(): Promise<void> {
    this.watchArmed();
    await Promise.all([
      this.read('records', () => this.readRecords(), this.recordsReady),
      this.read('headroom', () => this.readHeadroom(), this.headroomReady),
    ]);
    this.syncAll();
  }

  private syncAll(): void {
    // Not awaited: a project that answers slowly holds back only itself.
    for (const held of this.held) void this.sync(held);
    this.compose();
  }

  /**
   * A first read of months of records takes seconds, so a look does not wait for it: the boards are
   * shown without, and the picture is composed again when it lands. Later reads are waited for.
   */
  private read(what: 'records' | 'headroom', start: () => Promise<void>, ready: boolean): Promise<void> | undefined {
    let pending = this.reading.get(what);
    if (!pending) {
      pending = start().catch(() => undefined).finally(() => { this.reading.delete(what); });
      this.reading.set(what, pending);
      if (!ready) void pending.then(() => { if (this.timer) this.syncAll(); });
    }
    return ready ? pending : undefined;
  }

  private async readHeadroom(): Promise<void> {
    let error: string | undefined;
    try {
      await this.headroom.refresh();
      error = this.headroom.problem();
    } catch (err) {
      error = describe(err);
    }
    if (error !== undefined && error !== this.windowsError) console.error(`The usage windows could not be read: ${error}`);
    this.windowsError = error;
    // Tried is read: what failed is said, not awaited.
    this.headroomReady = true;
  }

  /** Never waited for by a look: an older record's checkout is asked of git, which can hang. */
  private watchArmed(): void {
    this.readingArmed ??= this.readArmed()
      .then((read) => { if (read && this.timer) this.compose(); })
      .finally(() => { this.readingArmed = undefined; });
  }

  /** True when the armed loops were read again. */
  private async readArmed(): Promise<boolean> {
    const paths = [join(stateRoot(), 'loop'), legacyArmedPath(), ...this.held.map((h) => join(loopDir(h.project.repo || '-'), 'armed.json'))];
    await this.files.look(paths);
    const armedStamp = paths.map((path) => this.files.stamp(path)).join('|');
    if (armedStamp === this.armedStamp) return false;
    try {
      const damaged: DamagedArmed[] = [];
      this.armed = await this.options.armed({ damaged: (record) => damaged.push(record), gitLimitMs: GIT_READ_LIMIT_MS });
      this.armedDamaged = damaged;
      this.armedRead = true;
      this.armedStamp = armedStamp;
      return true;
    } catch (err) {
      console.error(`The armed loops could not be read: ${describe(err)}`);
      return false;
    }
  }

  /** The damaged record that may be what armed this project: its own, or the older one where nothing readable arms it. */
  private damagedArmedFor(project: Project): string | undefined {
    const dir = slugDir(project.repo).toLowerCase();
    const found = this.armedDamaged.find((d) => d.dir?.toLowerCase() === dir)
      ?? (this.armedFor(project) ? undefined : this.armedDamaged.find((d) => d.dir === undefined));
    return found && `${found.path}: ${found.because}`;
  }

  /** Whether the run's dispatcher is gone, which only what was read just now can say. */
  private lost(run: RunRecord): boolean {
    return this.recordsError === undefined && !this.records.stale?.includes(run.id) && lostDispatcher(run);
  }

  private async readRecords(): Promise<void> {
    try {
      const next = await this.options.records();
      if (!this.recordsReady || !same(next.runs, this.records.runs) || !same(next.scorecards, this.records.scorecards)) {
        this.usual.clear();
        this.recordsRevision++;
      }
      this.records = next;
      this.recordsReady = true;
      this.recordsError = undefined;
    } catch (err) {
      if (this.recordsError === undefined) console.error(`The run records could not be read: ${describe(err)}`);
      this.recordsError = describe(err);
      throw err;
    }
  }

  /** What a project's picture reads from disk each time it is composed. */
  private filesOf(project: Project): string[] {
    if (!project.repo) return [];
    const dir = loopDir(project.repo);
    return [
      ...['state.json', 'paused.json', 'passes.log', 'passes.log.1'].map((f) => join(dir, f)),
      currentPath(project.repo), lockPath(project.repo),
      ...this.runsOf(project.repo).filter((r) => r.runtime === 'pi-local' && r.status === 'running').map(eventsFile),
    ];
  }

  /** Look at one project's files and store; composes again only when something of them moved. */
  private async sync(held: Held): Promise<void> {
    const { project } = held;
    if (held.busy) return;
    held.busy = true;
    const seen = (): string => JSON.stringify([held.freshness, held.error]);
    const before = seen();
    let moved = false;
    try {
      moved = await this.files.look(this.filesOf(project));
      if (project.failure()) return;
      const freshness = await project.console.freshness();
      const now = this.options.now().getTime();
      const due = now - this.polled < this.options.watchedMs && !freshness.refreshing && now - held.lastStore >= this.options.storeMs;
      const key = JSON.stringify([
        freshness.revision, this.recordsRevision, this.recordsError !== undefined,
        ...['state.json', 'paused.json'].map((f) => this.files.stamp(join(loopDir(project.repo), f))),
        this.files.stamp(currentPath(project.repo)),
      ]);
      held.freshness = freshness;
      if (due || key !== held.key) {
        if (due) held.lastStore = now;
        held.facts = await project.console.facts({ refresh: due ? 'behind' : 'none' });
        held.freshness = held.facts.freshness;
        held.key = key;
        moved = true;
      }
      delete held.error;
    } catch (err) {
      held.error = describe(err);
    } finally {
      held.busy = false;
      if (this.timer && (moved || seen() !== before)) this.compose();
    }
  }

  /** This repository's runs: its own, and those without an owner that its scorecards name. */
  private runsOf(repo: string): RunRecord[] {
    const linked = new Set(this.records.scorecards.filter((c) => c.repo === repo).flatMap((c) => c.runIds));
    return this.records.runs.filter((r) => r.repo === repo || (r.repo === undefined && linked.has(r.id)));
  }

  private stopped(repo: string): Set<string> {
    return new Set(this.records.scorecards.filter((c) => c.repo === repo).flatMap((c) => c.stops?.map((s) => s.runId) ?? []));
  }

  private usualOf(repo: string): UsualTimes {
    let usual = this.usual.get(repo);
    if (!usual) this.usual.set(repo, usual = usualTimes(this.runsOf(repo)));
    return usual;
  }

  private armedFor(project: Project): ArmedLoop | undefined {
    return this.armed.find((a) => a.slug.toLowerCase() === project.repo.toLowerCase())
      ?? this.armed.find((a) => resolve(a.repoPath) === project.repoPath);
  }

  private storeOf(held: Held): StoreFreshness {
    const error = held.project.failure() ?? held.error;
    const f = held.freshness;
    const readAt = f?.readAt ? { readAt: f.readAt } : {};
    if (error) return { state: 'failed', ...readAt, refreshing: false, error };
    if (!f) return { state: 'none', refreshing: true };
    return {
      state: f.error ? 'failed' : !f.readAt ? 'none' : f.saved ? 'saved' : 'fresh',
      ...readAt,
      refreshing: f.refreshing,
      ...(f.error ? { error: f.error } : {}),
    };
  }

  private recordsOf(held: Held): Pick<ProjectPicture, 'records' | 'recordsError' | 'damaged'> {
    const damaged = (this.records.damaged ?? [])
      .filter((d) => d.repo === undefined || d.repo === held.project.repo).map((d) => d.path).slice(0, 5);
    return {
      ...(this.recordsError !== undefined ? { records: 'failed', recordsError: this.recordsError }
        // A board built before its project had the records says so itself.
        : { records: this.recordsReady && !held.freshness?.readingRecords ? 'ready' : 'reading' }),
      ...(damaged.length > 0 ? { damaged } : {}),
    };
  }

  private pictureOf(held: Held, running: Set<string>, now: Date): ProjectPicture {
    const { project, facts } = held;
    const base = {
      id: project.id, name: project.name, repo: project.repo, store: this.storeOf(held),
      ...this.recordsOf(held),
      ...(facts?.board ? { board: facts.board } : {}),
      ...(facts?.policy ? { policy: facts.policy } : {}),
      now,
    };
    const nothing = { runs: [], usual: new Map(), paused: {}, loop: {}, passes: [] };
    // With no repository there are no files to tell its loop from, which is not the same as none being armed.
    if (!project.repo) {
      const unreadable = project.loopError ?? `${project.repoPath}: ${project.failure() ?? 'not a GitHub checkout'}`;
      return projectPicture({ ...base, ...nothing, loop: { unreadable } });
    }
    try {
      const runs: RunFact[] = this.runsOf(project.repo)
        .filter((r) => r.status === 'running' || r.status === 'remote-uncertain')
        .map((run) => {
          if (run.runtime !== 'pi-local' || run.status !== 'running') return { run, lost: this.lost(run) };
          const path = eventsFile(run);
          let tail = this.tails.get(run.id);
          if (!tail) {
            this.tails.set(run.id, tail = new EventTail(path));
            this.files.forget(path);
          }
          running.add(run.id);
          return { run, lost: this.lost(run), heard: this.files.read([path], () => tail.read()) };
        });
      const guarded = loopFiles(project.repo);
      const dir = loopDir(project.repo);
      const state = guarded.read(() => this.files.read([join(dir, 'state.json')], () => readState(project.repo)), 'state.json');
      const paused = guarded.read(() => this.files.read([join(dir, 'paused.json')], () => readPauses(project.repo)), 'paused.json');
      const armed = this.armedFor(project);
      // Who held the lock when it was last written, and whether that process is still there.
      const holder = guarded.read(() => this.files.read([lockPath(project.repo)], () => loopHolder(project.repo)));
      const pid = holder !== undefined && alive(holder) ? holder : undefined;
      const current = this.files.read([currentPath(project.repo)], () => readCurrent(project.repo, pid), String(pid));
      const unreadable = this.damagedArmedFor(project) ?? guarded.failure().error;
      return projectPicture({
        ...base,
        runs,
        usual: this.usualOf(project.repo),
        paused: paused ?? {},
        loop: {
          ...(state?.lastPass ? { lastPass: state.lastPass } : {}),
          ...(state ? { streaks: state.streaks } : {}),
          ...(unreadable !== undefined ? { unreadable } : {}),
          ...(this.armedRead ? {} : { armedUnread: true }),
          ...(armed ? { armed: { intervalSeconds: armed.intervalSeconds } } : {}),
          ...(pid !== undefined ? { pid } : {}),
          ...(current ? { current } : {}),
        },
        passes: this.files.read([join(dir, 'passes.log'), join(dir, 'passes.log.1')], () => recentPasses(dir, project.repo)),
      });
    } catch (err) {
      return projectPicture({ ...base, ...nothing, store: { ...base.store, state: 'failed', error: describe(err) } });
    }
  }

  private compose(): void {
    const now = this.options.now();
    const running = new Set<string>();
    const projects = this.held.map((h) => this.pictureOf(h, running, now));
    for (const id of this.tails.keys()) if (!running.has(id)) this.tails.delete(id);
    const windows = windowPictures(this.headroom.windows(), now);
    const unread = !this.headroomReady ? { windowsReading: true as const } : this.windowsError !== undefined ? { windowsError: this.windowsError } : {};
    const revision = digest({ projects, windows, ...unread });
    if (revision !== this.current.revision) this.current = { revision, at: now.toISOString(), projects, windows, ...unread };
  }
}
