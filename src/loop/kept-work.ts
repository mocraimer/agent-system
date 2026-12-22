import { existsSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { DispatchCommandResult } from '../commands.js';
import { listRuns, lostDispatcher } from '../core/run.js';
import type { RunRecord } from '../core/run.js';
import { readJson, writeJson } from '../core/store.js';
import type { CommitMarks } from './git.js';
import type { PassContext } from './types.js';

// A run that may change files works in a worktree the loop removes. What it changed is saved first,
// whatever the run came to: its files as a patch in its evidence folder, and commits no remote has under
// local refs. Until that is done a note beside the worktree says so, and nothing here removes a worktree
// that has one: not when a save fails, and not when the loop was killed during the run and a later
// attempt finds the folder.

/** The file in a run's evidence folder that holds what it changed. */
export const PATCH = 'worktree.patch';
/** Beside it, once everything is saved: what there is, for the next attempt. */
const RECORD = 'worktree.json';

interface Unsaved { taskId: string; /** The snapshot the run started from. */ before: string; marks: CommitMarks }
const noteOf = (dir: string): string => `${dir}.unsaved.json`;

/** What an earlier attempt left: a patch and the commit it applies to, and refs to commits it made. */
export interface EarlierWork { head: string; patch?: string; refs: string[] }

export interface KeptWork {
  /** Whether the run changed any file or made a commit no remote has; undefined when that could not be told. */
  changed?: boolean;
  /**
   * Where its changes are, for the summary of a run whose work is not delivered; empty when there are
   * none. The status issue shows summaries, so it names no absolute path; the pass log has those.
   */
  said: string;
}

/** Note what a run about to start in `dir` starts from. */
export async function beginWork(ctx: PassContext, dir: string, taskId: string): Promise<void> {
  const note: Unsaved = { taskId, before: await ctx.repo.snapshot(dir), marks: await ctx.repo.commitMarks(dir) };
  writeJson(noteOf(dir), note);
}

async function save(ctx: PassContext, dir: string, ran?: RunRecord): Promise<KeptWork & { commitsKept: boolean }> {
  const note = readJson<Unsaved>(noteOf(dir))!;
  const { head } = note.marks;
  let changed: boolean | undefined;
  let commitsKept = false;
  const said: string[] = [];
  try {
    const run = ran ?? runsOf(ctx, note.taskId).at(-1);
    const evidenceDir = run?.evidenceDir;
    const { refs, unsure } = await ctx.repo.keepCommits(dir, note.marks, run?.id ?? note.taskId);
    commitsKept = true;
    if (refs.length > 0) {
      changed = true;
      said.push(`Commits it made that no remote has are kept in the clone as ${refs.map((r) => `\`${r}\``).join(' and ')}.`);
    }
    const after = await ctx.repo.snapshot(dir);
    const files = after !== note.before;
    changed = files || changed ? true : unsure ? undefined : false;
    if (unsure) said.push('A stash made meanwhile may be its work too: `git stash list` in the clone shows it.');
    if (changed) {
      if (!evidenceDir) throw new Error('its run has no evidence folder');
      if (files) {
        const file = join(evidenceDir, PATCH);
        await ctx.repo.writePatch(dir, note.before, after, file);
        ctx.log(`what the run of task ${note.taskId} changed is kept in ${file}`);
        said.push(`What it changed is kept in the state directory as evidence/${basename(evidenceDir)}/${PATCH}; \`git apply\` takes it at ${head.slice(0, 8)}.`);
      }
      writeJson(join(evidenceDir, RECORD), { head, patch: files, refs });
    }
    rmSync(noteOf(dir), { force: true });
  } catch (err) {
    ctx.log(`could not save the changes in ${dir}: ${err instanceof Error ? err.message : String(err)}`);
    said.push(`What it changed could not be saved. The only copy is its worktree ${basename(dir)}, whose path is in the pass log: the next attempt tries to save it again, and does not remove it if it cannot.`);
  }
  return { ...(changed !== undefined ? { changed } : {}), said: said.map((s) => ` ${s}`).join(''), commitsKept };
}

/**
 * Save what the run that just ended in `dir` changed; without a result, its dispatch threw. Never
 * throws: what the run did is told either way.
 */
export async function endWork(ctx: PassContext, dir: string, result?: DispatchCommandResult): Promise<KeptWork> {
  if (!result || result.runtimeDispatched) return save(ctx, dir, result?.run);
  rmSync(noteOf(dir), { force: true });
  return { changed: false, said: '' };
}

/** A worktree for a run that may change files, after saving what an earlier one left unsaved in the same place. */
export async function openWorktree(ctx: PassContext, dir: string, ref: string, branch?: string): Promise<void> {
  if (existsSync(noteOf(dir)) && existsSync(dir)) {
    const { commitsKept } = await save(ctx, dir);
    if (existsSync(noteOf(dir))) {
      // Its files can be moved out of the way. Its commits cannot: git forgets them with the worktree.
      if (!commitsKept) throw new Error(`the worktree ${basename(dir)} holds work of an earlier run that could not be saved, so no attempt replaces it; the pass log has its path and the cause`);
      const aside = `${dir}-unsaved-${Date.now()}`;
      ctx.repo.setAside(dir, aside);
      ctx.log(`moved ${dir} aside to ${aside}`);
    }
  }
  rmSync(noteOf(dir), { force: true });
  await ctx.repo.addWorktree(dir, ref, branch);
}

/** Remove a worktree, unless it holds the only copy of what a run changed. */
export async function closeWorktree(ctx: PassContext, dir: string): Promise<void> {
  if (!existsSync(noteOf(dir))) await ctx.repo.removeWorktree(dir);
}

/** The runs of a task in this repository, oldest first: a task id names no repository, and one state directory serves several. */
const runsOf = (ctx: PassContext, taskId: string): RunRecord[] =>
  listRuns().filter((r) => r.repo === ctx.slug && r.taskId === taskId && r.evidenceDir !== undefined).sort((a, b) => a.startedAt.localeCompare(b.startedAt));

/** What the newest earlier attempt at a task left since one last delivered, for the prompt of the next one. */
export function earlierWork(ctx: PassContext, taskId: string): EarlierWork | undefined {
  const runs = runsOf(ctx, taskId);
  for (const run of runs.slice(runs.findLastIndex((r) => r.delivery?.status === 'delivered') + 1).reverse()) {
    const kept = readJson<{ head: string; patch: boolean; refs: string[] }>(join(run.evidenceDir!, RECORD));
    if (kept) return { head: kept.head, refs: kept.refs, ...(kept.patch ? { patch: join(run.evidenceDir!, PATCH) } : {}) };
  }
  return undefined;
}

/**
 * The task of a run at a pull request or ticket that nobody has confirmed stopped, whatever head or text
 * it was for. It works by its folder's path, so it would write in, and push from, a worktree put there.
 */
export const lostRunAt = (ctx: PassContext, stages: readonly string[], item: string): string | undefined =>
  listRuns().find((r) => r.repo === ctx.slug && r.loop?.item === item && stages.includes(r.loop.stage) && lostDispatcher(r))?.taskId;
