import { chooseOption, HUMAN_LABEL, noOption, noResult, optionsLabel, outputPath, previewDispatch, readOutput, runModel, short, waitsOnRun, whyNot, worktreeDir } from '../context.js';
import type { Choice, ChoiceRequest } from '../context.js';
import { closeWorktree, lostRunAt, openWorktree } from '../kept-work.js';
import { passedOver, stageCause } from '../causes.js';
import { AT_ONCE, NotWritten } from '../github.js';
import type { Comment, Issue } from '../github.js';
import { AUTO_LABEL, NEEDS_HUMAN_LABEL, onTicket, SHAPED_LABEL } from '../labels.js';
import { carries, loopComment, parseShapeState, renderShapeState, SHAPE_QUESTIONS_MARKER, shapeFingerprint, wholeBody } from '../markers.js';
import type { LoopComment, LoopText, ShapeState } from '../markers.js';
import {
  familyOf, GRANT_RULE_HEADING, numericLimit, resolveStopLine, rung, SHAPE_REVIEW_ROWS, shapeGrants, stageOptions, tierLabel,
} from '../policy.js';
import type { ShapeGrants, Tier } from '../policy.js';
import { shapePrompt, shapeReviewPrompt } from '../prompts.js';
import { neverLabelled, TAKEN_OFF, takenOff } from '../grant.js';
import type { TicketText } from '../grant.js';
import { ticketChanged } from '../still-stands.js';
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
 * state line recording where this stands, so the next pass knows whether to wait,
 * retry the review, or shape again. It is written after the questions it describes,
 * and before the labels: `shaped` accepts the proposal as it stood when it went on.
 *
 * A run can take an hour, and a person may decide the ticket meanwhile. So the ticket
 * is read again after each run, and nothing is written on one that was decided: after the
 * review nothing waits out a rate limit, and a draft that does is checked again first. A label
 * a person took off is such a decision, and the loop never puts it back.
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
    if (issue.labels.includes(AUTO_LABEL)) { skip('carries `auto`: left to the sweep, which checks what that covers'); continue; }

    const comments = await ctx.loopComments(issue.number);
    const proposal = ownProposal(ctx, comments);
    const fingerprint = rules.issueBodyHash(issue.body);
    const current = proposal !== undefined && shapeFingerprint(proposal, rules) === fingerprint;
    let state = proposal ? parseShapeState(proposal) : undefined;
    let next = nextStep(grants, proposal, current, state);
    const reviewed = grants !== 'none' && current && state?.state === 'shaped';
    if (next.kind === 'skip' && !reviewed) { skip(next.reason); continue; }
    if (planned >= perPass) { skip(`per-pass limit of ${perPass} reached; next pass`); continue; }
    if (grants !== 'none') {
      const history = await ctx.store.ticketText(issue.number).catch(() => undefined);
      if (!history) {
        (plan.unread ??= []).push(ref);
        skip('could not read who labelled the ticket and when, so nothing starts on it; the next pass asks again');
        continue;
      }
      if (takenOff(history)) { skip(TAKEN_OFF); continue; }
      // A pass that stopped between the state line and the labels. Only a ticket neither label was ever on
      // proves that. The review is done again, as a further attempt, since the ticket may have changed.
      if (reviewed && neverLabelled(history)) {
        state = { state: 'pending', shaper: state!.shaper, attempts: state!.attempts + 1, labels: [] };
        next = { kind: 'review', reason: 'reviewed clean, but the pass stopped before it applied the labels' };
      }
      if (next.kind === 'skip') { skip(next.reason); continue; }
    }

    // Each time a person answers the review's questions the body may stay the same, so the round
    // (questions asked so far) keeps a reshape's task id from repeating and exhausting its attempts.
    const round = comments.filter((c) => carries(c, SHAPE_QUESTIONS_MARKER)).length;
    const taskId = `loop-shape-${issue.number}-${fingerprint.slice(0, 8)}${round ? `-r${round}` : ''}`;
    const running = next.kind === 'review' ? reviewTaskId(issue.number, fingerprint, round, state!) : taskId;
    const lost = ctx.commands.lostRun(running) ? running : lostRunAt(ctx, ['shape', 'shape-review'], ref);
    if (lost) { skip(waitsOnRun(lost)); continue; }
    planned++;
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
          const changed = await ticketChanged(ctx, issue);
          if (changed) return changed;
          const shaped = await draftProposal(ctx, issue, { ...picked, tier: picked.tier }, taskId, stopLine.workType, stopLine.rung);
          if ('produced' in shaped) return shaped;
          // A person may have decided the ticket while the run worked, or while GitHub's rate limit held the draft back.
          const last: { answer?: Issue | ActResult } = {};
          const still = async (): Promise<boolean> => {
            const now = last.answer = await readAgain(ctx, issue.number, grants);
            if ('produced' in now && !now.decided) throw new Error(now.summary);
            return !('produced' in now);
          };
          draft = fit(shaped.draft, DRAFT_CHARS);
          shapeState = { state: 'pending', shaper: familyOf(picked.tier.runtime), attempts: 0, labels: [] };
          const body = proposalComment(header, grants === 'none' ? undefined : shapeState, draft);
          try {
            if (proposal) await ctx.store.updateComment(proposal.id, body, { still });
            commentId = proposal?.id ?? await ctx.store.createComment(issue.number, body, { still });
          } catch (err) {
            if (!last.answer || !('produced' in last.answer)) throw err;
            const kept = err instanceof NotWritten && err.kept ? `; the draft is kept in ${err.kept}` : '';
            return { ...last.answer, summary: `${last.answer.summary}${kept}` };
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

const reviewTaskId = (issue: number, fingerprint: string, round: number, state: ShapeState): string =>
  `loop-shape-review-${issue}-${fingerprint.slice(0, 8)}-r${round}-a${state.attempts + 1}`;

async function draftProposal(
  ctx: PassContext, issue: Issue, choice: Choice & { tier: Tier }, taskId: string, workType: string, stopLine: number,
): Promise<{ draft: string } | ActResult> {
  const { tier } = choice;
  const dir = worktreeDir(ctx, `shape-${issue.number}`);
  await openWorktree(ctx, dir, ctx.policyRef);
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
    await closeWorktree(ctx, dir);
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
  const taskId = reviewTaskId(r.issue.number, r.fingerprint, r.round, r.state);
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
  const changed = await ticketChanged(ctx, r.issue);
  if (changed) return changed;

  const dir = worktreeDir(ctx, `shape-review-${r.issue.number}`);
  await openWorktree(ctx, dir, ctx.policyRef);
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
    await closeWorktree(ctx, dir);
  }

  const now = await readAgain(ctx, r.issue.number, r.grants);
  if ('produced' in now) return now;

  const verdict = text === undefined ? undefined : parseShapeVerdict(text);
  const write = async (state: ShapeState, review?: string): Promise<void> => {
    const tail = review === undefined ? '' : `${REVIEW_HEADING} — ${reviewer}, ${independent ? 'independent' : 'same family as the draft'}\n\n${fit(review, REVIEW_CHARS)}`;
    await ctx.store.updateComment(r.commentId, proposalComment(r.header, state, `${r.draft}${tail}`), AT_ONCE);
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
  if (now.title !== r.issue.title || ctx.rules.issueBodyHash(now.body) !== r.fingerprint) {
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
  // The last write to the proposal, and then the label that accepts it: `acceptedShape` reads that order.
  await write({ ...r.state, state: 'shaped', labels, reviewer, independent }, text);
  for (const label of labels) await ctx.store.addLabel(onTicket(r.issue.number), label);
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
  const id = await ctx.store.createComment(number, body, AT_ONCE);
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
 * The ticket as it is after a run, or why the stage writes nothing on it: a person labelled or closed it
 * while the run worked. What they decided on was there before, so a draft posted now is one nobody read.
 */
async function readAgain(ctx: PassContext, number: number, grants: ShapeGrants): Promise<Issue | ActResult> {
  const now = await ctx.store.issue(number);
  const history = grants === 'none' ? undefined : await ctx.store.ticketText(number).catch(() => undefined);
  if (!now || (grants !== 'none' && !history)) return { produced: false, summary: 'the ticket could not be read again after the run, so nothing is posted; the next pass tries again' };
  const label = [SHAPED_LABEL, AUTO_LABEL, HUMAN_LABEL].find((l) => now.labels.includes(l));
  if (now.state === 'OPEN' && label === undefined) {
    return history && takenOff(history) ? { produced: false, decided: true, summary: `${TAKEN_OFF}; nothing is posted` } : now;
  }
  return { produced: false, decided: true, summary: `the ticket ${label ? `got \`${label}\`` : 'was closed'} while the run worked: it is decided, so nothing is posted` };
}

/**
 * The loop's proposal on a ticket. The operator shares the loop's account: a draft they posted by hand
 * counts where a person labels the ticket, and where the loop acts on a proposal by itself, only one it
 * wrote does. The shape stage and the sweep both ask here.
 */
function ownProposal(ctx: PassContext, comments: ReadonlyArray<LoopText<Comment>>): LoopText<Comment> | undefined {
  return comments.findLast((c) => carries(c, ctx.rules.SHAPE_MARKER) && (shapeGrants(ctx.policy) === 'none' || ctx.commands.wroteComment(c.id)));
}

/** When a comment was last written, or NaN where GitHub does not say, which no comparison passes. */
const writtenAt = (c: Comment): number => Date.parse(c.editedAt ?? (c.editedBy === undefined ? c.createdAt : ''));

/**
 * The draft that `shaped` accepted, for the run that works the ticket, or nothing: then the run works
 * from the granted title and body alone.
 *
 * The label accepts what was there when it was applied, by GitHub's times for both. A run can take an
 * hour, so a draft may be posted on a ticket a person has labelled meanwhile, and that one nobody read.
 * GitHub's times are whole seconds: in the same second only the loop's own order is known, its last write
 * and then the label, and its state line says so. A label from the loop's account on a proposal whose
 * state says anything else is not the loop's.
 */
export async function acceptedShape(ctx: PassContext, ticket: TicketText, comments: ReadonlyArray<LoopText<Comment>>): Promise<string | undefined> {
  const proposal = ticket.labels.includes(SHAPED_LABEL) ? ownProposal(ctx, comments) : undefined;
  if (!proposal || shapeFingerprint(proposal, ctx.rules) !== ctx.rules.issueBodyHash(ticket.body)) return undefined;
  const label = ticket.events.findLast((e) => e.type === 'labeled' && e.label === SHAPED_LABEL);
  if (!label) return undefined;
  const state = parseShapeState(proposal)?.state;
  const byLoop = label.actor.toLowerCase() === (await ctx.viewerLogin()).toLowerCase();
  if (byLoop && state !== undefined && state !== 'shaped') return undefined;
  const [written, applied] = [writtenAt(proposal), Date.parse(label.at)];
  if (!(written < applied || (written === applied && byLoop && state === 'shaped'))) return undefined;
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
