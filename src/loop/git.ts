import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** The last change queued on each clone, by path. Shared by every GitRepo in the process that names the clone. */
const changes = new Map<string, Promise<unknown>>();

/** Another process can hold one of git's own lock files for a moment: a model's run in its worktree, or a person. */
const LOCKED = /cannot lock ref|unable to create '.*\.lock'|could not lock|unable to lock/i;
const LOCK_RETRIES_MS = [250, 1000, 3000];

/**
 * The target repository's git, as the loop needs it.
 *
 * The loop never reads the working tree it is pointed at: other sessions switch
 * branches in that directory, so a file read there is whatever branch happened to
 * be checked out. Everything is read from the fetched base branch instead, and
 * work happens in worktrees the loop creates and removes itself. See
 * docs/adr/20261015-loop-policy-read-from-target-base.md.
 */
export interface Repo {
  readonly path: string;
  /** `owner/name` from the origin remote. */
  slug(): Promise<string>;
  fetch(refs: string[]): Promise<void>;
  /** A file's content at a ref, e.g. `origin/dev`. */
  show(ref: string, file: string): Promise<string>;
  /** Whether a file exists at a ref. */
  has(ref: string, file: string): Promise<boolean>;
  /** Resolve a ref in the target checkout or in the isolated worker worktree. */
  revParse(ref: string, dir?: string): Promise<string>;
  /** Commits reachable from `to` and not from `from`, newest first, with full messages. */
  log(from: string, to: string): Promise<Array<{ sha: string; message: string }>>;
  /** Lines and files `head` changes since it left `base`, without the paths these glob patterns match. A moved file counts only its edits, and a file git calls binary makes the lines Infinity. */
  changeSize(base: string, head: string, leaveOut: readonly string[]): Promise<{ lines: number; files: number }>;
  /** Create a worktree at `dir`. With `branch`, check out that branch; otherwise detach at `ref`. */
  addWorktree(dir: string, ref: string, branch?: string): Promise<void>;
  removeWorktree(dir: string): Promise<void>;
  /**
   * The files of a worktree as a tree: tracked ones and untracked ones git does not ignore, committed or
   * not. Two snapshots are equal when nothing was changed between them.
   */
  snapshot(dir: string): Promise<string>;
  /**
   * Write what changed between two snapshots to `file`, as a patch for `git apply`. It can take long and changes
   * nothing in the clone that another run reads, so no other change waits for it. The file is there only
   * when it holds all of it. Rejects with `PatchTooLarge`, before it reads a file, when the changed ones are too large.
   */
  writePatch(dir: string, from: string, to: string, file: string): Promise<void>;
  /** What `keepCommits` needs to know about a worktree before a run starts in it. */
  commitMarks(dir: string): Promise<CommitMarks>;
  /**
   * Keep the commits and stashes a run made in a worktree and that no remote has, under local refs named
   * after the run. Only writing the refs takes a turn among the changes to the clone. `unsure` when there may be more that could not be told from someone else's, as when
   * `since` is not known.
   */
  keepCommits(dir: string, since: CommitMarks | undefined, name: string): Promise<{ refs: string[]; unsure: boolean }>;
  /** Move a worktree's folder to `aside`, where git no longer works in it. */
  setAside(dir: string, aside: string): Promise<void>;
}

/** `logged` is how long the log of its HEAD was; `others` is where every local branch was: a commit one of them had is not the run's. */
export interface CommitMarks { head: string; branch?: string; stashes: string[]; logged: number; others: string[] }

/** Why no patch was written: git holds every changed file whole, several times over, to write and to check one. */
export class PatchTooLarge extends Error {
  constructor(bytes: number, limit: number) {
    super(`the files it changed are ${megabytes(bytes)} MB, more than the ${megabytes(limit)} MB a patch is made for`);
  }
}
const megabytes = (bytes: number): number => Math.ceil(bytes / 1e6);

export class GitRepo implements Repo {
  /** The most the changed files may take, before and after added up, for a patch of them to be written. */
  patchLimit = 100e6;

  /** `limitMs` stops a command that has not ended by then; the console passes one for its reads, the loop none. */
  constructor(readonly path: string, private readonly limitMs?: number) {}

  private async git(args: string[], dir = this.path): Promise<string> {
    try {
      // The default signal is one git answers by removing its lock files.
      const { stdout } = await run('git', ['-C', dir, ...args], { maxBuffer: 64 * 1024 * 1024, ...(this.limitMs === undefined ? {} : { timeout: this.limitMs }) });
      return stdout;
    } catch (err) {
      if (!this.stopped(err)) throw err;
      throw Object.assign(new Error(`git ${args[0]} did not answer in ${this.limitMs! / 1000} s and was stopped`), { killed: true });
    }
  }

  private stopped(err: unknown): boolean {
    return this.limitMs !== undefined && (err as { killed?: boolean }).killed === true;
  }

  async slug(): Promise<string> {
    // The configured URL, before any `insteadOf` rewrite: a fixture clone points a
    // GitHub-shaped name at a local repository.
    const url = (await this.git(['config', '--get', 'remote.origin.url'])).trim();
    const m = /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/.exec(url);
    if (!m) throw new Error(`The origin remote of ${this.path} is not a GitHub repository: ${url}`);
    return m[1]!;
  }

  /**
   * Run one change to the clone's refs or worktree list at a time. Runs in flight share
   * the clone, and git refuses or loses such changes when two overlap.
   */
  private change<T>(fn: () => Promise<T>): Promise<T> {
    const key = resolve(this.path);
    const mine = (changes.get(key) ?? Promise.resolve()).then(fn, fn);
    // A failure is the caller's; the next change starts either way.
    changes.set(key, mine.catch(() => {}));
    return mine;
  }

  /** Git, tried again when another process held one of its lock files. */
  private async locking(args: string[]): Promise<void> {
    for (const wait of [...LOCK_RETRIES_MS, undefined]) {
      try {
        await this.git(args);
        return;
      } catch (err) {
        if (wait === undefined || !LOCKED.test(err instanceof Error ? err.message : String(err))) throw err;
        await new Promise((done) => setTimeout(done, wait));
      }
    }
  }

  fetch(refs: string[]): Promise<void> {
    return this.change(() => this.locking(['fetch', '--quiet', 'origin', ...refs]));
  }

  show(ref: string, file: string): Promise<string> {
    return this.git(['show', `${ref}:${file}`]);
  }

  has(ref: string, file: string): Promise<boolean> {
    // A command stopped for time answers nothing: that is a failure, not an absent file.
    return this.git(['cat-file', '-e', `${ref}:${file}`]).then(() => true, (err: unknown) => {
      if (this.stopped(err)) throw err;
      return false;
    });
  }

  async revParse(ref: string, dir = this.path): Promise<string> {
    return (await this.git(['rev-parse', ref], dir)).trim();
  }

  async log(from: string, to: string): Promise<Array<{ sha: string; message: string }>> {
    const out = await this.git(['log', '--format=%H%x00%B%x1e', `${from}..${to}`]);
    return out.split('\x1e').map((e) => e.trim()).filter(Boolean).map((e) => {
      const [sha, ...rest] = e.split('\x00');
      return { sha: sha!.trim(), message: rest.join('\x00') };
    });
  }

  async changeSize(base: string, head: string, leaveOut: readonly string[]): Promise<{ lines: number; files: number }> {
    // One record per file: added, removed, path. With -z a moved file has an empty path and its two names follow as records of their own.
    const out = await this.git(['diff', '--numstat', '-z', '--find-renames', '--no-ext-diff', '--no-textconv', `${base}...${head}`,
      '--', ':/', ...leaveOut.map((glob) => `:(top,exclude,glob)${glob}`)]);
    const files = [...out.matchAll(/(?:^|\0)(\d+|-)\t(\d+|-)\t/g)];
    // Git gives a binary file `-` for a count, and one NUL byte makes source code binary: counted as none, it would hide any number of lines.
    const count = (n: string | undefined): number => (n === '-' ? Infinity : Number(n));
    return { lines: files.reduce((sum, [, added, removed]) => sum + count(added) + count(removed), 0), files: files.length };
  }

  addWorktree(dir: string, ref: string, branch?: string): Promise<void> {
    return this.change(async () => {
      // A folder already there is removed: a run's unsaved work is seen to before this, in `openWorktree`.
      await this.dropWorktree(dir);
      mkdirSync(dirname(dir), { recursive: true });
      await this.locking(['worktree', 'add', '--force', ...(branch ? ['-B', branch] : ['--detach']), dir, ref]);
    });
  }

  async remoteBranchExists(branch: string): Promise<boolean> {
    const out = await this.git(['ls-remote', '--heads', 'origin', `refs/heads/${branch}`]);
    return out.trim() !== '';
  }

  /** Commit one file in a worktree; returns the new head. */
  async commitFile(dir: string, file: string, message: string): Promise<string> {
    await run('git', ['-C', dir, 'add', '--', file]);
    await run('git', ['-C', dir, 'commit', '--quiet', '-m', message]);
    return (await run('git', ['-C', dir, 'rev-parse', 'HEAD'])).stdout.trim();
  }

  /** Push a worktree's head to a branch. Never forced: a push that is not a fast-forward fails. */
  async push(dir: string, branch: string): Promise<void> {
    await this.change(() => run('git', ['-C', dir, 'push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`]));
  }

  deleteRemoteBranch(branch: string): Promise<void> {
    return this.change(() => this.locking(['push', '--quiet', 'origin', '--delete', branch]));
  }

  removeWorktree(dir: string): Promise<void> {
    return this.change(() => this.dropWorktree(dir));
  }

  private async dropWorktree(dir: string): Promise<void> {
    if (existsSync(dir)) {
      try {
        await this.git(['worktree', 'remove', '--force', dir]);
      } catch {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    await this.locking(['worktree', 'prune']);
  }

  async snapshot(dir: string): Promise<string> {
    const tracked = await run('git', ['-C', dir, 'ls-files', '--stage', '-z'], { maxBuffer: MAX, encoding: 'buffer' });
    // Without the file times of the worktree's own index, so git reads every file, both times, and one it
    // stores differently from how it checks it out is the same in both snapshots.
    return withIndex(async (env) => {
      const read = run('git', ['-C', dir, 'update-index', '-z', '--index-info'], { env });
      read.child.stdin!.end(tracked.stdout);
      await read;
      await run('git', ['-C', dir, 'add', '--all'], { env, maxBuffer: MAX });
      return (await run('git', ['-C', dir, 'write-tree'], { env })).stdout.trim();
    });
  }

  /** The size of every file that differs between two trees, on both sides, from what git has on record of it. */
  private async changedBytes(dir: string, from: string, to: string): Promise<number> {
    const { stdout } = await run('git', ['-C', dir, 'diff-tree', '-r', '-z', from, to], { maxBuffer: MAX });
    const blobs = [...stdout.matchAll(/:\d+ \d+ ([0-9a-f]+) ([0-9a-f]+) \w\0/g)].flatMap((m) => [m[1]!, m[2]!]).filter((sha) => !/^0+$/.test(sha));
    const read = run('git', ['-C', dir, 'cat-file', '--batch-check=%(objectsize)'], { maxBuffer: MAX });
    read.child.stdin!.end(blobs.map((sha) => `${sha}\n`).join(''));
    // A repository inside the worktree is named by a commit that is not here, and has no size.
    return (await read).stdout.split('\n').reduce((sum, size) => sum + (Number(size) || 0), 0);
  }

  async writePatch(dir: string, from: string, to: string, file: string): Promise<void> {
    const bytes = await this.changedBytes(dir, from, to);
    if (bytes > this.patchLimit) throw new PatchTooLarge(bytes, this.patchLimit);
    const part = `${file}.partial`;
    // The run could write here too: git would write through a link, and then read back whatever it leads to.
    rmSync(part, { force: true });
    try {
      await run('git', ['-C', dir, 'diff-tree', '-r', '-p', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', `--output=${part}`, from, to], { maxBuffer: MAX });
      // Git reports success when it could not write all of it, as on a full disk, so what is there is applied.
      const got = await withIndex(async (env) => {
        await run('git', ['-C', dir, 'read-tree', from], { env });
        await run('git', ['-C', dir, 'apply', '--cached', '--whitespace=nowarn', part], { env, maxBuffer: MAX });
        return (await run('git', ['-C', dir, 'write-tree'], { env })).stdout.trim();
      });
      if (got !== to) throw new Error('the patch written does not hold every change');
      renameSync(part, file);
    } catch (err) {
      rmSync(part, { force: true });
      throw err;
    }
  }

  async commitMarks(dir: string): Promise<CommitMarks> {
    const branch = await branchOf(dir);
    return { head: await this.revParse('HEAD', dir), ...(branch ? { branch } : {}), stashes: (await this.stashes()).map((s) => s.sha),
      logged: logOf(entryOf(dir)!).length, others: (await this.git(['for-each-ref', '--format=%(objectname)', 'refs/heads'])).split('\n').filter(Boolean) };
  }

  async keepCommits(dir: string, marks: CommitMarks | undefined, name: string): Promise<{ refs: string[]; unsure: boolean }> {
    const entry = entryOf(dir);
    // Nothing of it is left to read or to lose.
    if (!entry || !existsSync(entry)) return { refs: [], unsure: true };
    // Every commit this worktree's HEAD was ever at: the log is the worktree's own, and began with it. It
    // has what an unfinished rebase, a reset or a detached HEAD no longer shows.
    const log = logOf(entry);
    // Without marks, it began where its log does, and no stash can be told from someone else's.
    const since = marks ?? { head: log[0]!.split(' ', 2)[1]!, stashes: (await this.stashes()).map((s) => s.sha), logged: 0, others: [] };
    const been = new Set(log.flatMap((line) => line.split(' ', 2)).filter((sha) => !/^0+$/.test(sha)));
    const made = new Set(been);
    const current = await branchOf(dir);
    for (const branch of [since.branch, current]) {
      const tip = branch && await this.revParse(`refs/heads/${branch}`).catch(() => undefined);
      if (tip) made.add(tip);
    }
    // What git set aside to put back when a rebase or merge ends is named only here.
    for (const file of ['rebase-merge/autostash', 'rebase-apply/autostash', 'MERGE_AUTOSTASH']) {
      if (existsSync(join(entry, file))) made.add(readFileSync(join(entry, file), 'utf8').trim());
    }
    // Stashes belong to the whole clone, where a person works too. The run's are new, made at a commit and on
    // a branch this worktree was at, and reset this worktree as they were made. Short of the last, or on no
    // branch, one could be either's: it is left alone and not named.
    const branches = new Set([since.branch, current, ...log.flatMap((line) => /\tcheckout: moving from (\S+) to (\S+)$/.exec(line)?.slice(1) ?? [])]);
    const resets = log.slice(since.logged).flatMap((line) => /> (\d+) \S+\treset: moving to HEAD$/.exec(line)?.slice(1).map(Number) ?? []);
    let unsure = marks === undefined;
    for (const s of await this.stashes()) {
      if (since.stashes.includes(s.sha) || !been.has(s.base) || (s.branch !== undefined && !branches.has(s.branch))) continue;
      if (s.branch !== undefined && resets.some((at) => Math.abs(at - s.at) <= 1)) made.add(s.sha);
      else unsure = true;
    }
    const loose = new Set((await run('git', ['-C', dir, 'rev-list', '--ignore-missing', ...made, '--not', since.head, ...since.others, '--remotes'], { maxBuffer: MAX })).stdout.split('\n'));
    const tips = [...made].filter((sha) => loose.has(sha));
    const refs: string[] = [];
    for (const sha of tips.length > 1 ? (await this.git(['merge-base', '--independent', ...tips])).split('\n').filter(Boolean) : tips) {
      const ref = `refs/agentsys/${name}/${sha.slice(0, 12)}`;
      await this.change(() => this.locking(['update-ref', ref, sha]));
      refs.push(ref);
    }
    return { refs, unsure };
  }

  /** The clone's stashes: the commit each was made at, and its branch; undefined when it was on none, or does not say. */
  private async stashes(): Promise<Array<{ sha: string; base: string; at: number; branch?: string }>> {
    if (!await this.revParse('refs/stash').catch(() => undefined)) return [];
    const out = await this.git(['log', '--walk-reflogs', '--format=%H%x00%P%x00%ct%x00%gs', 'refs/stash']);
    return out.split('\n').filter(Boolean).map((line) => {
      const [sha, parents, at, subject] = line.split('\0');
      const branch = /^(?:WIP on|On) (\S+): /.exec(subject!)?.[1];
      return { sha: sha!, base: parents!.split(' ')[0]!, at: Number(at), ...(branch !== undefined ? { branch } : {}) };
    });
  }

  setAside(dir: string, aside: string): Promise<void> {
    return this.change(() => {
      // Git in it has to fail before a new worktree takes the folder's name, and with it the entry this file
      // names. Pointed at nothing rather than removed: without the file, git would look in the folders above.
      writeFileSync(join(dir, '.git'), 'gitdir: /set-aside-by-agentsys\n');
      renameSync(dir, aside);
      return Promise.resolve();
    });
  }
}

const MAX = 64 * 1024 * 1024;

/** The folder in the clone where git keeps a worktree's HEAD and log. */
function entryOf(dir: string): string | undefined {
  try {
    const named = /^gitdir: (.+)$/m.exec(readFileSync(join(dir, '.git'), 'utf8'))?.[1];
    return named && resolve(dir, named);
  } catch {
    return undefined;
  }
}

const logOf = (entry: string): string[] => readFileSync(join(entry, 'logs', 'HEAD'), 'utf8').split('\n').filter(Boolean);

/** The branch a worktree is on, or undefined on none. */
async function branchOf(dir: string): Promise<string | undefined> {
  return (await run('git', ['-C', dir, 'symbolic-ref', '-q', '--short', 'HEAD']).catch(() => undefined))?.stdout.trim();
}

/** Run git commands on an index of their own, so nothing in the worktree's, a lock or a half-finished merge, stops them. */
async function withIndex<T>(use: (env: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
  const scratch = mkdtempSync(join(tmpdir(), 'agentsys-index-'));
  try {
    return await use({ ...process.env, GIT_INDEX_FILE: join(scratch, 'index') });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
