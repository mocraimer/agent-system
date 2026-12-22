import { chooseOption, HUMAN_LABEL, noOption, noResult, optionsLabel, outputPath, previewDispatch, readOutput, runModel, short, whyNot, worktreeDir } from '../context.js';
import type { Choice, ChoiceRequest } from '../context.js';
import { passedOver, stageCause } from '../causes.js';
import type { Comment, Issue } from '../github.js';
import { AUTO_LABEL, NEEDS_HUMAN_LABEL, onTicket, SHAPED_LABEL } from '../labels.js';
import { carries, loopComment, parseShapeState, renderShapeState, SHAPE_QUESTIONS_MARKER, shapeFingerprint, wholeBody } from '../markers.js';
import type { LoopComment, LoopText, ShapeState } from '../markers.js';
import {
  familyOf, GRANT_RULE_HEADING, numericLimit, resolveStopLine, rung, SHAPE_REVIEW_ROWS, shapeGrants, stageOptions, tierLabel,
} from '../policy.js';
import type { ShapeGrants, Tier } from '../policy.js';
import { shapePrompt, shapeReviewPrompt } from '../prompts.js';
import type { ActResult, Item, PassContext, StagePlan } from '../types.js';

/** Reviews that may run and give no usable verdict on one proposal before it goes to a person. */
export const SHAPE_REVIEW_ATTEMPTS = 2;

/** Where the review's verdict lines begin in a proposal comment; the draft is what comes before. */
const REVIEW_HEADING = '\n\n---\n\n## Shape review';

/**
 * GitHub refuses a comment over 65,536 characters. A draft, a review or the review folded into a
 * questions comment is cut to fit, with a note, rather than lose the write and re-run the shape.
 */
const DRAFT_CHARS = 50_000;
const REVIEW_CHARS = 10_000;

function fit(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n\n_(cut at ${max} characters of ${text.length}; the run's output file holds the rest)_`;
}

/**
 * Rung 0, and rung 1 where the target opts in: shape every unshaped ticket.
 *
 * Which tickets are unshaped, and whether a posted proposal still matches its ticket,
 * are the repository's own rules (`shape-candidates.mjs`). A run drafts the proposal
 * (figure-out, then define); the loop posts it under the proposal marker with the
 * body's fingerprint.
 *
 * What happens next is the store configuration's "shape grants" row. At `none`, the
 * default, nothing more: a person reads the proposal and applies `shaped` and `auto`.
 * At `shaped` or `auto`, a model of the other family reviews the proposal, and the
 * loop acts on its verdict: `shaped` when it is clean, also `auto` when it is simple
 * enough and independent and the row is `auto`, and `loop:needs-human` with the
 * questions posted when a person must answer first. The proposal's header carries a
 * state line recording where this stands, written after the writes it describes, so
 * the next pass knows whether to wait, retry the review, or shape again.
 */
export async function planShape(ctx: PassContext): Promise<StagePlan> {
  const { rules, policy } = ctx;
  const plan: StagePlan = { stage: 'shape', rung: rung(policy, 'proposal'), items: [], notes: [], faults: [] };
  const perPass = numericLimit(policy, 'shape runs per pass');
  const grants = shapeGrants(policy);
  let planned = 0;

  for (const issue of rules.shapeable(ctx.issues, null)) {
    const stopLine = resolveStopLine(policy, issue.labels);
    const ref = `#${issue.number}`;
    const skip = (reason: string): void => { plan.items.push({ ref, stopLine, decision: { kind: 'skip', reason } }); };
    if (issue.labels.includes(HUMAN_LABEL)) { skip('HUMAN label — not store-defined, left for the operator'); continue; }
    if (grants !== 'none' && issue.labels.includes(NEEDS_HUMAN_LABEL)) { skip(`waiting on a person's answer (${NEEDS_HUMAN_LABEL})`); continue; }
    if (grants !== 'none' && issue.labels.includes(AUTO_LABEL)) { skip('carries auto — granted already'); continue; }

    const comments = await ctx.loopComments(issue.number);
    // The operator shares the loop's account. A draft they posted by hand counts where a person labels the
    // ticket; where the loop acts on a proposal by itself, only one it wrote counts.
    const proposal = comments.filter((c) => carries(c, rules.SHAPE_MARKER) && (grants === 'none' || ctx.commands.wroteComment(c.id))).pop();
    const fingerprint = rules.issueBodyHash(issue.body);
    const current = proposal !== undefined && shapeFingerprint(proposal, rules) === fingerprint;
    const state = proposal ? parseShapeState(proposal) : undefined;
    const next = nextStep(grants, proposal, current, state);
    if (next.kind === 'skip') { skip(next.reason); continue; }
    if (planned >= perPass) { skip(`per-pass limit of ${perPass} reached; next pass`); continue; }
    planned++;

    // Each time a person answers the review's questions the body may stay the same, so the round
    // (questions asked so far) keeps a reshape's task id from repeating and exhausting its attempts.
    const round = comments.filter((c) => carries(c, SHAPE_QUESTIONS_MARKER)).length;
    const taskId = `loop-shape-${issue.number}-${fingerprint.slice(0, 8)}${round ? `-r${round}` : ''}`;
    const header = [rules.SHAPE_MARKER, rules.renderShapeFingerprint(fingerprint)];
    const request: ChoiceRequest = {
      stage: 'shape', subject: ref, taskId, actions: ['author-changes'],
      ...(next.kind === 'review' ? { options: stageOptions(policy, SHAPE_REVIEW_ROWS) } : {}),
    };
    const on = next.kind === 'review' ? optionsLabel(stageOptions(policy, SHAPE_REVIEW_ROWS)) : optionsLabel(stageOptions(policy, 'shape'));
    const item: Item = {
      ref,
      stopLine,
      decision: { kind: 'dispatch', detail: `${next.reason}; ${next.kind === 'review' ? 'review' : 'shape'} on ${on}` },
      act: async () => {
        let draft: string;
        let shapeState: ShapeState;
        let commentId: number;
        if (next.kind === 'review') {
          draft = draftOf(wholeBody(proposal!));
          shapeState = state!;
          commentId = proposal!.id;
        } else {
          const picked = await chooseOption(ctx, request);
          if (!picked.tier) return noOption(picked);
          const shaped = await draftProposal(ctx, issue, { ...picked, tier: picked.tier }, taskId, stopLine.workType, stopLine.rung);
          if ('produced' in shaped) return shaped;
          draft = fit(shaped.draft, DRAFT_CHARS);
          shapeState = { state: 'pending', shaper: familyOf(picked.tier.runtime), attempts: 0, labels: [] };
          const body = proposalComment(header, grants === 'none' ? undefined : shapeState, draft);
          if (proposal) {
            await ctx.store.updateComment(proposal.id, body);
            commentId = proposal.id;
          } else {
            commentId = await ctx.store.createComment(issue.number, body);
          }
          ctx.commands.recordLoop(taskId, { stage: 'shape', item: ref, workType: stopLine.workType, stopLine: stopLine.rung, wrote: `comment ${commentId}` });
          const posted = `proposal ${proposal ? 'updated' : 'posted'} as comment ${commentId}, fingerprint ${short(fingerprint)}`;
          if (grants === 'none') return { produced: true, summary: posted };
        }
        return reviewAndLabel(ctx, { issue, draft, state: shapeState, commentId, header, grants, fingerprint, round, workType: stopLine.workType, stopLine: stopLine.rung });
      },
    };
    await previewDispatch(ctx, item, request);
    plan.items.push(item);
  }
  return plan;
}

type Step = { kind: 'skip'; reason: string } | { kind: 'shape' | 'review'; reason: string };

/** What the stage does for one ticket, from its proposal and the state line the loop left there. */
export function nextStep(grants: ShapeGrants, proposal: LoopText<Comment> | undefined, current: boolean, state: ShapeState | undefined): Step {
  if (!proposal) return { kind: 'shape', reason: 'no proposal the loop wrote' };
  if (!current) return { kind: 'shape', reason: 'proposal stale' };
  if (grants === 'none') return { kind: 'skip', reason: 'proposal current' };
  if (!state) return { kind: 'shape', reason: 'proposal predates the shape review' };
  if (state.state === 'needs-human') return { kind: 'shape', reason: `answered: ${NEEDS_HUMAN_LABEL} removed since the review asked` };
  if (state.state === 'pending') return { kind: 'review', reason: `review pending (attempt ${state.attempts + 1} of ${SHAPE_REVIEW_ATTEMPTS})` };
  return { kind: 'skip', reason: `shaped by the loop (${state.labels.join(', ')}); ${SHAPED_LABEL} since removed by a person, left alone` };
}

async function draftProposal(
  ctx: PassContext, issue: Issue, choice: Choice & { tier: Tier }, taskId: string, workType: string, stopLine: number,
): Promise<{ draft: string } | ActResult> {
  const { tier } = choice;
  const dir = worktreeDir(ctx, `shape-${issue.number}`);
  await ctx.repo.addWorktree(dir, ctx.policyRef);
  try {
    const out = outputPath(ctx, taskId);
    const result = await runModel(ctx, {
      outputPath: out, loop: { stage: 'shape', item: `#${issue.number}`, workType, stopLine },
      stage: 'shape', template: 'shape', tier, taskId, cwd: dir, actions: ['author-changes'], timeoutMs: 3_600_000,
      prompt: shapePrompt({ repo: ctx.slug, issue, outputPath: out }),
    });
    const draft = result.outcome.kind === 'completed' ? readOutput(out, result) : undefined;
    if (!draft) return { produced: false, summary: `no proposal: ${whyNot(result)}`, ...noResult('shape', tier, result, choice) };
    return { draft };
  } finally {
    await ctx.repo.removeWorktree(dir);
  }
}

interface Review {
  issue: Issue;
  draft: string;
  state: ShapeState;
  commentId: number;
  header: string[];
  grants: ShapeGrants;
  fingerprint: string;
  round: number;
  workType: string;
  stopLine: number;
}

/**
 * Review a posted proposal on a tier of the family that did not draft it, and act on
 * the verdict. A same-family tier runs only when no other-family tier can start, and
 * its review never grants `auto`.
 */
async function reviewAndLabel(ctx: PassContext, r: Review): Promise<ActResult> {
  const ref = `#${r.issue.number}`;
  const options = stageOptions(ctx.policy, SHAPE_REVIEW_ROWS);
  const taskId = `loop-shape-review-${r.issue.number}-${r.fingerprint.slice(0, 8)}-r${r.round}-a${r.state.attempts + 1}`;
  const base: ChoiceRequest = { stage: 'shape', subject: `${ref} review`, taskId, actions: ['author-changes'] };
  const other = options.filter((t) => familyOf(t.runtime) !== r.state.shaper);
  let picked = await chooseOption(ctx, { ...base, options: other });
  let independent = true;
  if (!picked.tier) {
    const same = options.filter((t) => familyOf(t.runtime) === r.state.shaper);
    const fallback = await chooseOption(ctx, { ...base, options: same });
    const causes = [...picked.causes ?? [], ...fallback.causes ?? []];
    if (!fallback.tier) return noOption({ ...picked, causes, reason: `${picked.reason ?? 'no other-family tier'}; same family: ${fallback.reason ?? 'none'}` });
    picked = { ...fallback, causes };
    independent = false;
  }
  const tier = picked.tier!;
  const reviewer = `${tier.model}·${tier.effort}`;

  const dir = worktreeDir(ctx, `shape-review-${r.issue.number}`);
  await ctx.repo.addWorktree(dir, ctx.policyRef);
  let text: string | undefined;
  let unread: Pick<ActResult, 'causes' | 'heldBy'> = { causes: [...passedOver(picked.causes), stageCause('the shape review gave no usable verdict', tier)] };
  try {
    const out = outputPath(ctx, taskId);
    const result = await runModel(ctx, {
      // Scored as its own knob, so a review run is never read as evidence about the proposal.
      outputPath: out, loop: { stage: 'shape-review', item: ref, workType: r.workType, stopLine: r.stopLine },
      stage: 'shape', template: 'shape-review', tier, taskId, cwd: dir, actions: ['author-changes'], timeoutMs: 1_800_000,
      prompt: shapeReviewPrompt({ repo: ctx.slug, issue: r.issue, proposal: r.draft, grantRuleHeading: GRANT_RULE_HEADING, outputPath: out }),
    });
    // A review that never reached a runtime is not an attempt: the next pass asks again.
    if (!result.runtimeDispatched) return { produced: false, summary: `review not dispatched: ${whyNot(result)}`, ...noResult('shape', tier, result, picked) };
    text = result.outcome.kind === 'completed' ? readOutput(out, result) : undefined;
    if (text === undefined) unread = noResult('shape', tier, result, picked);
  } finally {
    await ctx.repo.removeWorktree(dir);
  }

  const verdict = text === undefined ? undefined : parseShapeVerdict(text);
  const write = async (state: ShapeState, review?: string): Promise<void> => {
    const tail = review === undefined ? '' : `${REVIEW_HEADING} — ${reviewer}, ${independent ? 'independent' : 'same family as the draft'}\n\n${fit(review, REVIEW_CHARS)}`;
    await ctx.store.updateComment(r.commentId, proposalComment(r.header, state, `${r.draft}${tail}`));
  };

  if (!verdict) {
    const attempts = r.state.attempts + 1;
    if (attempts < SHAPE_REVIEW_ATTEMPTS) {
      await write({ ...r.state, attempts });
      return { produced: false, summary: `review by ${tierLabel(tier)} gave no usable verdict (attempt ${attempts} of ${SHAPE_REVIEW_ATTEMPTS}); the next pass reviews again`, ...unread };
    }
    const asked = await askPerson(ctx, r.issue.number, [], [`The shape review gave no usable verdict ${attempts} times. Read the proposal, correct the ticket if it needs it, and remove \`${NEEDS_HUMAN_LABEL}\` to have it shaped again.`], text);
    await write({ ...r.state, state: 'needs-human', attempts, labels: [NEEDS_HUMAN_LABEL], reviewer, independent });
    return { produced: true, summary: `review gave no usable verdict ${attempts} times; ${NEEDS_HUMAN_LABEL} applied, comment ${asked}` };
  }

  // Two model runs separate reading the ticket from labelling it. An edit made meanwhile was read by
  // neither, so nothing is labelled on it: the proposal stays pending, and the next pass works from the
  // new text (a changed body is reshaped, a changed title reviewed again).
  const now = await ctx.store.issue(r.issue.number);
  if (!now || now.title !== r.issue.title || ctx.rules.issueBodyHash(now.body) !== r.fingerprint) {
    return { produced: false, summary: 'the ticket changed while it was reviewed; nothing labelled, the next pass works from the new text' };
  }

  if (verdict.blockers > 0 || verdict.blockerLines.length > 0 || verdict.questions.length > 0) {
    const asked = await askPerson(ctx, r.issue.number, verdict.blockerLines, verdict.questions, text);
    await write({ ...r.state, state: 'needs-human', labels: [NEEDS_HUMAN_LABEL], reviewer, independent }, text);
    return { produced: true, summary: `review found ${verdict.blockers} blocker(s), ${verdict.questions.length} question(s); ${NEEDS_HUMAN_LABEL} applied, questions in comment ${asked}` };
  }

  // Ticket text and comments steer the draft the review judges, so `auto` goes only to a ticket that
  // a collaborator opened and on which nobody else has commented.
  const grantAuto = verdict.simple && independent && r.grants === 'auto' && await collaboratorsOnly(ctx, r.issue.number);
  const labels = grantAuto ? [SHAPED_LABEL, AUTO_LABEL] : [SHAPED_LABEL];
  for (const label of labels) await ctx.store.addLabel(onTicket(r.issue.number), label);
  await write({ ...r.state, state: 'shaped', labels, reviewer, independent }, text);
  const why = grantAuto ? ''
    : !verdict.simple ? ' (not simple enough to grant)'
      : !independent ? ' (same-family review grants no auto)'
        : r.grants !== 'auto' ? ` (row is ${r.grants})` : ' (someone outside the repository opened or commented on it: a person grants auto)';
  return { produced: true, summary: `review clean on ${tierLabel(tier)}; applied ${labels.join(', ')}${why}` };
}

/** Post the questions first, then the label, so the label never stands without its questions. */
async function askPerson(ctx: PassContext, number: number, blockers: string[], questions: string[], review: string | undefined): Promise<number> {
  const body = loopComment({ opening: [SHAPE_QUESTIONS_MARKER], text: [
    `**This ticket needs a person before the loop can shape it.** Answer below, then remove the \`${NEEDS_HUMAN_LABEL}\` label; the loop shapes it again with your answer.`,
    '',
    ...(blockers.length ? ['### Blockers', ...blockers.map((b) => `- ${b}`), ''] : []),
    ...(questions.length ? ['### Questions', ...questions.map((q) => `- ${q}`), ''] : []),
    ...(review ? ['<details><summary>The full shape review</summary>', '', fit(review, REVIEW_CHARS), '', '</details>'] : []),
  ] });
  const id = await ctx.store.createComment(number, body);
  await ctx.store.addLabel(onTicket(number), NEEDS_HUMAN_LABEL);
  return id;
}

/** Whether only the repository's owner, members and collaborators have written on the issue. */
async function collaboratorsOnly(ctx: PassContext, issue: number): Promise<boolean> {
  if (!await ctx.store.openedByCollaborator(issue)) return false;
  return (await ctx.store.comments(issue)).every((c) => c.trusted === true);
}

/** A proposal comment: the loop's markers, with the state line where the loop acts on it, then what the run wrote. */
const proposalComment = (header: string[], state: ShapeState | undefined, text: string): LoopComment =>
  loopComment({ opening: [...header, ...(state ? [renderShapeState(state)] : [])], text: `\n${text}\n` });

/**
 * The draft that `shaped` accepted, for the run that works the ticket: the loop account's own proposal,
 * while its fingerprint is the granted body's. The stage never rewrites the proposal of a ticket labelled
 * `shaped`, so what the label accepted is what the run gets. Without the label nobody accepted it.
 */
export function acceptedShape(ticket: { body: string; labels: string[] }, comments: ReadonlyArray<LoopText<Comment>>, rules: PassContext['rules']): string | undefined {
  const proposal = ticket.labels.includes(SHAPED_LABEL) ? comments.findLast((c) => carries(c, rules.SHAPE_MARKER)) : undefined;
  if (!proposal || shapeFingerprint(proposal, rules) !== rules.issueBodyHash(ticket.body)) return undefined;
  return draftOf(wholeBody(proposal)) || undefined;
}

/** The draft part of a proposal comment: after the header, before any review the loop appended. */
function draftOf(body: string): string {
  const text = body.replace(/\r\n/g, '\n');
  const start = text.indexOf('\n\n');
  const draft = start < 0 ? '' : text.slice(start + 2);
  const end = draft.indexOf(REVIEW_HEADING);
  return (end < 0 ? draft : draft.slice(0, end)).trimEnd();
}

export interface ShapeVerdict { blockers: number; simple: boolean; blockerLines: string[]; questions: string[] }

/**
 * The verdict at the end of a shape review, or undefined when there is not exactly one
 * well-formed `SHAPE_VERDICT:` line. Lines are read only at the start of a line, so an
 * indented or quoted example does not count.
 */
export function parseShapeVerdict(text: string): ShapeVerdict | undefined {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const verdicts = lines.filter((l) => /^SHAPE_VERDICT:/.test(l));
  if (verdicts.length !== 1) return undefined;
  const m = /^SHAPE_VERDICT:\s*blockers=(\d+)\s+simple=(yes|no)\s*$/.exec(verdicts[0]!);
  if (!m) return undefined;
  // "none" and its kin say there is nothing; they are not a blocker or a question.
  const empty = /^(none|n\/a|-|—)\.?$/i;
  const field = (prefix: string): string[] => lines.filter((l) => l.startsWith(prefix)).map((l) => l.slice(prefix.length).trim()).filter((l) => l && !empty.test(l));
  return { blockers: Number(m[1]), simple: m[2] === 'yes', blockerLines: field('BLOCKER:'), questions: field('QUESTION:') };
}
