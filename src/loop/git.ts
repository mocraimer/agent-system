import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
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
  /** Write what changed between two snapshots to `file`, as a patch for `git apply`. */
  writePatch(from: string, to: string, file: string): Promise<void>;
}

export class GitRepo implements Repo {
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
    // An index of its own, so a lock or a half-finished merge in the worktree's cannot stop it, and
    // without that one's file times: git then reads every file, both times, so one it stores
    // differently from how it checks it out is the same in both snapshots.
    const scratch = mkdtempSync(join(tmpdir(), 'agentsys-index-'));
    const options = { env: { ...process.env, GIT_INDEX_FILE: join(scratch, 'index') }, maxBuffer: 64 * 1024 * 1024 };
    try {
      const tracked = await run('git', ['-C', dir, 'ls-files', '--stage', '-z'], { maxBuffer: options.maxBuffer, encoding: 'buffer' });
      const read = run('git', ['-C', dir, 'update-index', '-z', '--index-info'], options);
      read.child.stdin!.end(tracked.stdout);
      await read;
      await run('git', ['-C', dir, 'add', '--all'], options);
      return (await run('git', ['-C', dir, 'write-tree'], options)).stdout.trim();
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  async writePatch(from: string, to: string, file: string): Promise<void> {
    await this.git(['diff-tree', '-r', '-p', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', `--output=${file}`, from, to]);
  }
}
