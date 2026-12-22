import { existsSync, renameSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { DispatchCommandResult } from '../commands.js';
import { listRuns } from '../core/run.js';
import { readJson, writeJson } from '../core/store.js';
import type { PassContext } from './types.js';

// A run that may change files works in a worktree the loop removes. What it changed is saved first, as a
// patch in its evidence folder, whatever the run came to. Until that is done a note beside the worktree
// says so, and nothing here removes a worktree that has one: not when a save fails, and not when the
// loop was killed during the run and a later attempt finds the folder.

/** The file in a run's evidence folder that holds what it changed. */
export const PATCH = 'worktree.patch';

interface Unsaved { taskId: string; /** The snapshot the run started from, and the commit that was. */ before: string; head: string }
const noteOf = (dir: string): string => `${dir}.unsaved.json`;

export interface KeptWork {
  /** Whether the run changed any file, committed or not; undefined when that could not be read. */
  changed?: boolean;
  /**
   * Where its changes are, for the summary of a run whose work is not delivered; empty when there are
   * none. The status issue shows summaries, so it names no absolute path; the pass log has those.
   */
  said: string;
}

/** Note what a run about to start in `dir` starts from. */
export async function beginWork(ctx: PassContext, dir: string, taskId: string): Promise<void> {
  const note: Unsaved = { taskId, before: await ctx.repo.snapshot(dir), head: await ctx.repo.revParse('HEAD', dir) };
  writeJson(noteOf(dir), note);
}

async function save(ctx: PassContext, dir: string, ran?: string): Promise<KeptWork> {
  const note = readJson<Unsaved>(noteOf(dir))!;
  const evidenceDir = ran ?? runsOf(note.taskId).at(-1)?.evidenceDir;
  let changed: boolean | undefined;
  try {
    const after = await ctx.repo.snapshot(dir);
    changed = after !== note.before;
    let said = '';
    if (changed) {
      if (!evidenceDir) throw new Error('its run has no evidence folder');
      const file = join(evidenceDir, PATCH);
      await ctx.repo.writePatch(note.before, after, file);
      ctx.log(`what the run of task ${note.taskId} changed is kept in ${file}`);
      said = ` What it changed is kept in the state directory as evidence/${basename(evidenceDir)}/${PATCH}; \`git apply\` takes it at ${note.head.slice(0, 8)}.`;
    }
    rmSync(noteOf(dir), { force: true });
    return { changed, said };
  } catch (err) {
    ctx.log(`could not save the changes in ${dir}: ${err instanceof Error ? err.message : String(err)}`);
    return { ...(changed !== undefined ? { changed } : {}),
      said: ` What it changed could not be saved. The only copy is its worktree ${basename(dir)}, whose path is in the pass log: the next attempt tries to save it again, and moves it aside if it cannot.` };
  }
}

/**
 * Save what the run that just ended in `dir` changed; without a result, its dispatch threw. Never
 * throws: what the run did is told either way.
 */
export async function endWork(ctx: PassContext, dir: string, result?: DispatchCommandResult): Promise<KeptWork> {
  if (!result || result.runtimeDispatched) return save(ctx, dir, result?.run?.evidenceDir);
  rmSync(noteOf(dir), { force: true });
  return { changed: false, said: '' };
}

/** A worktree for a run that may change files, after saving what an earlier one left unsaved in the same place. */
export async function openWorktree(ctx: PassContext, dir: string, ref: string, branch?: string): Promise<void> {
  const note = readJson<Unsaved>(noteOf(dir));
  if (note && existsSync(dir)) {
    await save(ctx, dir);
    // A run nobody has confirmed stopped may still be writing: moved, its folder goes on taking that.
    if (existsSync(noteOf(dir)) || ctx.commands.lostRun(note.taskId)) {
      const aside = `${dir}-unsaved-${Date.now()}`;
      renameSync(dir, aside);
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

const runsOf = (taskId: string) => listRuns().filter((r) => r.taskId === taskId && r.evidenceDir !== undefined).sort((a, b) => a.startedAt.localeCompare(b.startedAt));

/** The patch the newest earlier attempt at a task left, for the prompt of the next one. */
export function earlierWork(taskId: string): string | undefined {
  return runsOf(taskId).map((r) => join(r.evidenceDir!, PATCH)).filter((file) => existsSync(file)).at(-1);
}
