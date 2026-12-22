import type { PullRequest, Store } from './github.js';
import type { Decision, StagePlan } from './types.js';

/**
 * Labels in this namespace are the loop's own writing.
 *
 * Outside it, a label is a person's act, with one exception: the shape stage's
 * three ticket labels below, which a target repository lets the loop apply by
 * opting in (store-config "shape grants"). Every loop comment posts under the
 * operator's own GitHub login, so a label is the last signal that separates what
 * a person decided from what the machine did. Reserving one namespace for the
 * loop keeps that signal readable for pull requests; for the shape labels, the
 * loop's state marker in the proposal comment records which ones it applied.
 */
export const LOOP_NAMESPACE = 'loop:';

/**
 * The ticket labels the shape stage applies when the target opts in: `shaped` after a
 * clean review of its proposal, `auto` when that review also finds the work simple
 * enough, and `loop:needs-human` when a person must answer first. Nothing else in the
 * loop applies them to a ticket, and the loop never removes them from one: removing
 * one is a person's answer.
 *
 * `loop:needs-human` is the store's one label for "a person must act". It sits in the
 * loop's namespace because the loop applies it; on a ticket, a person removes it. On a
 * pull request it is one of the status labels below, which the status sync sets and clears.
 */
export const SHAPED_LABEL = 'shaped';
export const AUTO_LABEL = 'auto';
export const NEEDS_HUMAN_LABEL = 'loop:needs-human';
export const SHAPE_LABELS = [SHAPED_LABEL, AUTO_LABEL, NEEDS_HUMAN_LABEL] as const;
export type ShapeLabel = typeof SHAPE_LABELS[number];

export const STATUS_WORKING = 'loop:working';
export const STATUS_BLOCKED = 'loop:blocked';
/** A pull request the loop cannot advance without a person's decision or repair. */
export const STATUS_NEEDS_HUMAN = NEEDS_HUMAN_LABEL;
/** A pull request at its stop-line, waiting for a person's merge. */
export const STATUS_READY = 'loop:ready';
export const STATUS_SKIPPED = 'loop:skipped';

/**
 * In precedence order: the first one a pull request earns is the one it carries. Needing a person
 * outranks being ready, so a pull request is never shown ready to merge while something blocks it.
 */
export const STATUS_LABELS = [STATUS_WORKING, STATUS_BLOCKED, STATUS_NEEDS_HUMAN, STATUS_READY, STATUS_SKIPPED] as const;

/**
 * Status labels earlier builds set and this one does not. The status sync takes them off the pull
 * requests it manages, so no pull request keeps a status nothing maintains any more
 * (docs/adr/20261221-needs-human-and-ready-replace-stopped.md).
 */
export const RETIRED_STATUS_LABELS = ['loop:stopped'] as const;

export type StatusLabel = typeof STATUS_LABELS[number];

/**
 * How each status label looks when the loop has to make it.
 *
 * A repository that has never carried these has none of them, and a label the
 * loop owns is one it can create rather than wait for a person to prepare.
 */
const STATUS_LABEL_DEFINITIONS: Record<Exclude<StatusLabel, ShapeLabel>, { color: string; description: string }> = {
  [STATUS_WORKING]: { color: '1D76DB', description: 'The loop is moving this pull request: dispatched or queued this pass' },
  [STATUS_BLOCKED]: { color: 'D93F0B', description: 'The loop wants to act and was refused: quota, concurrency, or no reachable tier' },
  [STATUS_READY]: { color: '0E8A16', description: 'At its stop-line: the loop is done with this pull request and it waits for your merge' },
  [STATUS_SKIPPED]: { color: 'CFD3D7', description: 'The loop does not act on this pull request at all' },
};

const SHAPE_LABEL_DEFINITIONS: Record<ShapeLabel, { color: string; description: string }> = {
  [SHAPED_LABEL]: { color: '0E8A16', description: 'Shaped: its definition of done is accepted' },
  [AUTO_LABEL]: { color: '5319E7', description: 'Granted: the loop may build it unattended up to its stop-line' },
  [NEEDS_HUMAN_LABEL]: { color: 'B60205', description: 'The loop needs a person: on a ticket, answer then remove this label; on a PR, decide or fix' },
};

/** How any label the loop may apply looks when the loop has to create it. */
export function labelDefinition(label: string): { color: string; description: string } {
  const definition = { ...STATUS_LABEL_DEFINITIONS, ...SHAPE_LABEL_DEFINITIONS }[label as StatusLabel | ShapeLabel];
  if (!definition) throw new Error(`"${label}" is not a label the loop applies.`);
  return definition;
}

/**
 * Labels a person applies and the loop only ever reads.
 *
 * Listed here so one file holds the whole vocabulary; nothing in the loop may
 * pass these to a label write.
 */
export const HUMAN_LABEL = 'HUMAN';
export const ACCEPT_FINDINGS_LABEL = 'accept-findings';
export const APPLY_COMMENT_LABEL = 'apply-comment';
export const REVIEW_AGAIN_LABEL = 'review-again';

/** The operator labels the loop consumes and clears once it has acted on them. */
export const ONE_SHOT_LABELS = [ACCEPT_FINDINGS_LABEL, APPLY_COMMENT_LABEL, REVIEW_AGAIN_LABEL] as const;

/**
 * What a label write acts on. GitHub numbers tickets and pull requests in one sequence and labels both
 * through one endpoint, so a bare number does not say which rules apply. `loop:needs-human` is on both:
 * the status sync sets and clears it on a pull request, and on a ticket only a person may take it off.
 */
export interface LabelSubject { kind: 'ticket' | 'pull request'; number: number }
export const onTicket = (number: number): LabelSubject => ({ kind: 'ticket', number });
export const onPull = (number: number): LabelSubject => ({ kind: 'pull request', number });

const APPLICABLE: Record<LabelSubject['kind'], readonly string[]> = { ticket: SHAPE_LABELS, 'pull request': STATUS_LABELS };
const REMOVABLE: Record<LabelSubject['kind'], readonly string[]> = {
  // Taking a label off a ticket is a person's answer, so the loop takes none off.
  ticket: [],
  'pull request': [...STATUS_LABELS, ...RETIRED_STATUS_LABELS, ...ONE_SHOT_LABELS],
};

/**
 * Refuse applying any label the loop does not own on that kind of subject.
 *
 * Called by the store's own label method rather than by its callers, so no path
 * through the loop can apply a label a person owns: `HUMAN`, `question`, `security`,
 * or an operator instruction. A ticket takes the shape labels, which the shape stage
 * applies only where the target's store configuration opts in; a pull request takes
 * the status labels.
 */
export function assertApplicable(label: string, kind: LabelSubject['kind']): void {
  if (APPLICABLE[kind].includes(label)) return;
  throw new Error(`On a ${kind} the loop may only apply its own labels (${APPLICABLE[kind].join(', ')}); "${label}" is a person's to apply.`);
}

/**
 * Refuse removing any label the loop neither owns nor was handed on that kind of subject.
 *
 * On a pull request this is wider than what it may apply, by a retired status and by an
 * operator label naming a single action, which is consumed when the loop takes that
 * action: that is what keeps it a one-shot instruction rather than a standing grant.
 */
export function assertRemovable(label: string, kind: LabelSubject['kind']): void {
  if (REMOVABLE[kind].includes(label)) return;
  throw new Error(`On a ${kind} the loop may only remove ${REMOVABLE[kind].join(', ') || 'no label'}; "${label}" is a person's to remove.`);
}

/** Refuse a label write whose number is not the kind of subject the caller named. */
export function assertSubject(on: LabelSubject, isPull: boolean): void {
  const actual = isPull ? 'pull request' : 'ticket';
  if (on.kind !== actual) throw new Error(`Refusing to change a label: #${on.number} is a ${actual}, not a ${on.kind}.`);
}

/** `PR #123` → 123; anything else, including a bare ticket ref, → undefined. */
export function pullRefNumber(ref: string): number | undefined {
  const m = /^PR #(\d+)$/.exec(ref);
  return m ? Number(m[1]) : undefined;
}

/**
 * The status one stage decision implies, or undefined where it implies none.
 *
 * A skip carries its own `owner` where the stage that wrote it knows the skip
 * settles who moves next. A skip without one — "reviewed at head", "one ticket
 * per pass" — says only that this stage had nothing to do, which the next stage
 * may contradict.
 */
export function statusOf(decision: Decision): StatusLabel | undefined {
  if (decision.kind === 'dispatch') return STATUS_WORKING;
  if (decision.kind === 'blocked') return STATUS_BLOCKED;
  return decision.owner;
}

/**
 * The one status label a pull request carries, across every stage that saw it.
 *
 * A pull request appears in several stage plans at once — #710 is a dispatch in
 * both review and fix, while #679 is an uninformative skip in review and a
 * "no progress" skip in fix — so a label read off a single stage would
 * contradict another stage's view of the same pull request.
 */
export function statusByPull(plans: readonly StagePlan[]): Map<number, StatusLabel> {
  return new Map([...situationsByPull(plans)].map(([number, situation]) => [number, situation.label]));
}

/** The status one pull request carries and the stage and reason of the first decision that earned it. */
export interface Situation { label: StatusLabel; stage: string; reason: string }

/**
 * Per pull request, the winning status with where it came from, so a comment can say why the label is
 * what it is. The one place that picks a winner: a tie keeps the first item in plan order.
 */
export function situationsByPull(plans: readonly StagePlan[]): Map<number, Situation> {
  const best = new Map<number, Situation>();
  for (const plan of plans) {
    for (const item of plan.items) {
      const number = pullRefNumber(item.ref);
      if (number === undefined) continue;
      const status = statusOf(item.decision);
      if (!status) continue;
      const held = best.get(number);
      if (held === undefined || rank(status) < rank(held.label)) {
        const d = item.decision;
        best.set(number, { label: status, stage: plan.stage, reason: d.kind === 'dispatch' ? d.detail : d.reason });
      }
    }
  }
  return best;
}

const rank = (label: StatusLabel): number => STATUS_LABELS.indexOf(label);

/**
 * Put each open pull request's status label where the pass's own plans say it is.
 *
 * Only ever called for a pass that planned every stage. A pass restricted to some
 * of them sees part of each pull request's situation, and a label written from
 * that would state the part as the whole.
 *
 * A pull request no stage had an opinion about is the operator's: nothing in the
 * loop is going to move it, so it needs a person. A retired status an earlier build
 * set is taken off. Every write names a pull request, and the store refuses it on a
 * ticket, so a ticket's `loop:needs-human` stays the shape stage's to add and a
 * person's to remove.
 */
export async function syncStatusLabels(
  store: Pick<Store, 'addLabel' | 'removeLabel'>,
  pulls: readonly PullRequest[],
  base: string,
  plans: readonly StagePlan[],
): Promise<string[]> {
  const derived = statusByPull(plans);
  const lines: string[] = [];
  for (const pr of pulls) {
    if (pr.baseRefName !== base) continue;
    const want = derived.get(pr.number) ?? STATUS_NEEDS_HUMAN;
    const managed: readonly string[] = [...STATUS_LABELS, ...RETIRED_STATUS_LABELS];
    const held = (pr.labels ?? []).filter((l) => managed.includes(l));
    if (held.length === 1 && held[0] === want) continue;
    for (const stale of held) {
      if (stale === want) continue;
      await store.removeLabel(onPull(pr.number), stale);
    }
    if (!held.includes(want)) await store.addLabel(onPull(pr.number), want);
    lines.push(`labels: PR #${pr.number} ${held.length ? held.join(',') : 'none'} → ${want}`);
  }
  return lines;
}
