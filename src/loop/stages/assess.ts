import { carries, loopComment, loopWords } from '../markers.js';
import { chooseOption, noOption, noResult, optionsLabel, outputPath, previewDispatch, readOutput, runModel, short, waitsOnRun, whyNot, worktreeDir } from '../context.js';
import type { ChoiceRequest } from '../context.js';
import { passedOver, stageCause } from '../causes.js';
import { rung, stageOptions } from '../policy.js';
import { assessPrompt } from '../prompts.js';
import { changesTo, notRead, withdrawn } from '../still-stands.js';
import type { Issue } from '../github.js';
import type { ActResult, Item, PassContext, StagePlan } from '../types.js';

/** A heading that declines, for a run that puts its refusal where the assessment's title goes. */
const DECLINES = /^(no assessment|(i )?(can(no|['’])t|could(n['’]t| not)|unable|not able)|sorry|unfortunately)\b/i;
/** A run saying it could not do the work or deliver it. */
const INABILITY = new RegExp([
  /\bno assessment\b/, /\b(sorry|unfortunately)\b/, /\b(unable|not able) to\b/,
  /\b(I|we)\b[^.\n]{0,40}\b(can(no|['’])t|could(n['’]t| not)|did(n['’]t| not) (write|save|finish))\b/,
  /\b(was|were) (blocked|denied|refused|declined|not granted)\b/, /\bnot (saved|written)\b/,
].map((r) => r.source).join('|'), 'i');
/** How many lines may come before the assessment's own heading. */
const PREAMBLE_LINES = 12;

/**
 * The assessment a reply holds, or why it holds none the loop may post. The assess prompt asks for a
 * reply that opens with the assessment's heading. A few lines before it are dropped, unless they say the
 * run could not do or deliver the work: posting what follows would hide that. A ticket the reply passes
 * over is not a reason to withhold the rest. The reasons quote nothing: they are posted on GitHub.
 */
export function assessmentIn(reply: string, tickets: readonly number[]): { text: string } | { refused: string } {
  const lines = reply.trim().split('\n');
  const at = lines.findIndex((l) => /^#{1,6}\s+\S/.test(l));
  const before = (at < 0 ? lines : lines.slice(0, at)).slice(0, PREAMBLE_LINES).join('\n');
  if (INABILITY.test(before) || (at >= 0 && DECLINES.test(lines[at]!.replace(/^#+\s+|[*_`]/g, '')))) return { refused: 'the reply opens by saying the run could not do or deliver the work' };
  if (at < 0 || at > PREAMBLE_LINES) return { refused: `the reply has no heading in its first ${PREAMBLE_LINES + 1} lines` };
  const text = lines.slice(at).join('\n');
  if (!tickets.some((n) => new RegExp(`#${n}(?!\\d)`).test(text))) return { refused: 'the reply names none of the quoted tickets' };
  return { text };
}

/**
 * Rung 1: keep one current assessment on each effort's tracking issue.
 *
 * The candidate set and the fingerprint that says whether an assessment is still
 * current are the repository's (`auto-candidates.mjs` `decide`). A current
 * fingerprint costs nothing. A stale one gets a model run that proposes a verdict
 * per ticket; the loop posts it as the single assessment comment. Labels, bodies
 * and states of the assessed tickets are never touched.
 */
export async function planAssess(ctx: PassContext): Promise<StagePlan> {
  const { rules, policy } = ctx;
  const plan: StagePlan = { stage: 'assess', rung: rung(policy, 'granted'), items: [], notes: [], faults: [] };

  const efforts = [...new Set(ctx.issues.flatMap((i) => i.labels.filter((l) => l.startsWith('effort:'))))].sort();
  for (const effort of efforts) {
    const candidates = rules.candidates(ctx.issues, effort);
    let tracking;
    try {
      tracking = rules.trackingIssue(ctx.issues, effort);
    } catch (err) {
      if (candidates.length > 0) {
        plan.items.push({ ref: effort, decision: { kind: 'blocked', reason: `no tracking issue: ${err instanceof Error ? err.message : String(err)}` } });
      }
      continue;
    }
    const ref = `#${tracking.number} (${effort})`;
    const dependencyStates: Record<number, string> = {};
    for (const n of new Set(candidates.flatMap((i) => rules.dependsOn(i.body)))) {
      dependencyStates[n] = await ctx.store.issueState(n);
    }
    const comments = await ctx.loopComments(tracking.number);
    const prior = comments.filter((c) => carries(c, rules.MARKER)).pop();
    const decision = rules.decide({
      issues: ctx.issues, effortLabel: effort, dependencyStates, devHead: ctx.baseSha, priorComment: prior ? loopWords(prior) : null,
    });
    if (!decision.shouldRun) {
      plan.items.push({ ref, decision: { kind: 'skip', reason: `assessment current — ${decision.reason}` } });
      continue;
    }

    const post = async (text: string): Promise<number> => {
      const body = loopComment({ opening: [rules.MARKER, rules.renderFingerprint(decision.fingerprint)], text: `\n${text}\n` });
      if (prior) {
        await ctx.store.updateComment(prior.id, body);
        return prior.id;
      }
      return ctx.store.createComment(tracking.number, body);
    };

    /** Why nothing is posted after all: what the assessment would be about is not what was planned. */
    const moved = async (): Promise<ActResult | undefined> => {
      let now: Issue[];
      try {
        now = await ctx.store.listOpenIssues();
      } catch (err) {
        return notRead('the open tickets', err);
      }
      const changes = [tracking, ...candidates].flatMap((was) => changesTo(was, now.find((i) => i.number === was.number)).map((what) => `#${was.number} ${what}`));
      return changes.length > 0 ? withdrawn(changes.join('; ')) : undefined;
    };

    // An empty backlog is still worth saying once, and saying it needs no model.
    if (candidates.length === 0) {
      plan.items.push({
        ref,
        decision: { kind: 'dispatch', detail: 'no ticket awaits a verdict; post that without a model run' },
        act: async () => {
          const left = await moved();
          if (left) return left;
          const id = await post(`No open ticket in \`${effort}\` awaits a verdict (read at ${ctx.base} ${short(ctx.baseSha)}).`);
          return { produced: true, summary: `assessment comment ${id} says the queue is clear` };
        },
      });
      continue;
    }

    const taskId = `loop-assess-${tracking.number}-${decision.fingerprint.slice(0, 8)}`;
    if (ctx.commands.lostRun(taskId)) { plan.items.push({ ref, decision: { kind: 'skip', reason: waitsOnRun(taskId) } }); continue; }
    const request: ChoiceRequest = { stage: 'assess', subject: ref, taskId, actions: ['review'] };
    const item: Item = {
      ref,
      decision: { kind: 'dispatch', detail: `${decision.reason}; assess ${candidates.map((c) => `#${c.number}`).join(' ')} on ${optionsLabel(stageOptions(policy, 'assess'))}` },
      act: async () => {
        const picked = await chooseOption(ctx, request);
        if (!picked.tier) return noOption(picked);
        const tier = picked.tier;
        const left = await moved();
        if (left) return left;
        const dir = worktreeDir(ctx, `assess-${tracking.number}`);
        await ctx.repo.addWorktree(dir, `origin/${ctx.base}`);
        try {
          const out = outputPath(ctx, taskId);
          const result = await runModel(ctx, {
            outputPath: out, loop: { stage: 'assess', item: `#${tracking.number}`, workType: 'tracking' },
            stage: 'assess', template: 'assess', tier, taskId, cwd: dir, actions: ['review'], timeoutMs: 1_800_000,
            prompt: assessPrompt({
              repo: ctx.slug, base: ctx.base, baseSha: ctx.baseSha, effortLabel: effort,
              tickets: candidates.map((c) => ({ number: c.number, title: c.title, labels: c.labels, body: c.body })),
            }),
          });
          const text = result.outcome.kind === 'completed' ? readOutput(out, result) : undefined;
          if (!text) return { produced: false, summary: `no assessment: ${whyNot(result)}`, ...noResult('assess', tier, result, picked) };
          const found = assessmentIn(text, candidates.map((c) => c.number));
          if ('refused' in found) {
            const why = `no assessment posted: ${found.refused}; the reply stays in run ${result.run?.id ?? taskId}'s evidence`;
            // The run was paid for and its answer is on this machine only: a fault is what the operator sees.
            return {
              produced: false, summary: why,
              causes: [...passedOver(picked.causes), stageCause('the assess run finished and its reply was not posted', tier)],
              faults: [{ stage: 'assess', kind: 'error', subject: ref, detail: 'an assessment run finished and its reply was not posted', evidence: `${why}; \`agentsys status --task ${taskId}\` finds the run` }],
            };
          }
          const id = await post(found.text);
          ctx.commands.recordLoop(taskId, { stage: 'assess', item: `#${tracking.number}`, workType: 'tracking', wrote: `comment ${id}` });
          return { produced: true, summary: `assessment comment ${id} ${prior ? 'updated' : 'posted'}, fingerprint ${short(decision.fingerprint)}` };
        } finally {
          await ctx.repo.removeWorktree(dir);
        }
      },
    };
    await previewDispatch(ctx, item, request);
    plan.items.push(item);
  }
  return plan;
}
