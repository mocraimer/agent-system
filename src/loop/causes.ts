import { basename } from 'node:path';
import type { WindowVerdict } from '../core/admission.js';
import type { ActionId, RuntimeId } from '../core/authority.js';
import type { OutcomeKind } from '../core/outcome.js';
import { tierLabel } from './policy.js';
import type { Tier } from './policy.js';
import type { PassStage } from './types.js';

type Option = Pick<Tier, 'runtime' | 'model' | 'effort'>;

/** A stage's actions on one runtime that no grant or approval covers. */
export interface MissingGrant {
  stage: PassStage;
  runtime: RuntimeId;
  actions: ActionId[];
}

/**
 * One reason an item could not go ahead, in a form the stall rule keys on.
 *
 * `key` names the cause and nothing that changes from pass to pass — no count,
 * percentage, time, run id or local path — so the same cause keeps one fault
 * issue. `detail` is this pass's full reason, numbers included, for the pass log
 * and the issue's evidence. `wait` is set only when the block has a known end:
 * a usage window whose reset will let the job in, a run whose live dispatcher ends it
 * at its time limit, or a grant a person issues. A run whose dispatcher is gone has no
 * such end: its time limit went with the dispatcher.
 * `runtime` is the option's, where the cause belongs to one. `unready` marks a runtime that could not start,
 * which is reported once in a fault of its own. `passedOver` marks an option that could not start before
 * another one ran: it is evidence, and the run is what the item stalled on.
 */
export interface BlockCause {
  key: string;
  detail: string;
  runtime?: RuntimeId;
  wait?: { on: 'reset' | 'run'; what: string } | { on: 'grant'; what: string; grant: MissingGrant };
  unready?: true;
  passedOver?: true;
}

/** Every absolute or home path in a text cut to its file name; a URL is not one. */
const withoutPaths = (text: string): string => text
  .replace(/(['"`])((?:~|file:\/\/)?\/[^'"`\n]*)\1/g, (_, quote: string, path: string) => `${quote}${basename(path)}${quote}`)
  .replace(/(^|[\s(=,:[])((?:~|file:\/\/)?\/(?!\/)[^\s'"`(),:\]]*\/[^\s'"`(),:\]]*)/g, (_, before: string, path: string) => `${before}${basename(path)}`);

/** What a failed child process said went wrong; Node's own first line gives only the command. */
function commandFailure(text: string): string | undefined {
  const [first = '', ...rest] = text.split('\n').map((l) => l.trim()).filter((l) => l !== '');
  const command = /^(?:Error: )?Command failed: (.+)$/.exec(first)?.[1];
  if (command === undefined) return undefined;
  const said = rest.find((l) => /^(fatal|error)\b/i.test(l)) ?? rest[0];
  const name = withoutPaths(command).replace(/ -C \S+/, '').split(' ').slice(0, 2).join(' ');
  return `${name} failed${said ? `: ${said}` : ''}`;
}

/**
 * The first sentence of a system message with everything that varies between
 * passes taken out: a local path becomes its file name, and a word holding a
 * digit — a percentage, a time, a run id, a commit — becomes `N`. An exit code
 * and an HTTP status stay, because they say which failure it was.
 */
export function causeKey(text: string): string {
  const line = withoutPaths(commandFailure(text) ?? text.trim().split('\n', 1)[0]!);
  const sentence = /^(.*?[.!?])(\s|$)/.exec(line)?.[1] ?? line;
  return sentence
    .replace(/\b(HTTP|exit|exited) \d{1,3}\b|[\w.@:+-]*\d[\w.@:+-]*|\b[0-9a-f]{7,40}\b/g, (word, kept?: string) => (kept ? word : 'N'))
    .replace(/\s+/g, ' ');
}

/**
 * The key of an item that carries no cause of its own: the stage's words before
 * the first colon, since what follows can differ on every run.
 */
export const reasonKey = (text: string): string => causeKey(text.split(/:\s/, 1)[0]!);

/**
 * Why this window's reset would not let the job in, or nothing when it would.
 *
 * After a reset the window is empty but for the reservations that outlive it:
 * those of runs whose end is not confirmed. A run whose dispatcher is alive gives its
 * reservation back when it ends, so it never makes a wait endless; recovery marks the
 * reservation of one whose dispatcher is gone unconfirmed. The room is
 * measured from the threshold before any ramp, which a reset also ends.
 */
function noKnownEnd(w: WindowVerdict, runtime: string): { key: string; more?: string } | undefined {
  const empty = (w.baseThresholdPercent ?? w.thresholdPercent) - w.marginPercent;
  if (empty < w.estimatePercent) {
    return {
      key: `the job's estimate and margin exceed the ${w.kind} threshold on ${runtime}`,
      more: `a reset cannot help: an empty window has room for ${empty.toFixed(1)}% and the job needs ${w.estimatePercent.toFixed(1)}%`,
    };
  }
  if (w.outstanding && empty - w.outstanding.percent < w.estimatePercent) {
    return {
      key: `runs with an unconfirmed end hold the ${w.kind} window on ${runtime}`,
      more: `a reset does not return the ${w.outstanding.percent.toFixed(1)}% held for ${w.outstanding.runs.join(', ')}; `
        + '`agentsys recover` settles the runs whose end it can show, and `agentsys resolve-pi` a Pi run you have confirmed stopped',
    };
  }
  if (w.resetsAt === undefined || (w.hoursToReset ?? 0) <= 0) {
    return { key: `${w.kind} window full on ${runtime}, reset time passed or unreadable` };
  }
  return undefined;
}

/**
 * The causes behind one option being unavailable, from what refused it.
 *
 * An admission refusal waits only when every window that refused will have room
 * for the job at a reset still ahead; otherwise each window that has no such end
 * is a cause a person has to look at. A missing grant or approval waits on the
 * operator, named by stage and runtime.
 *
 * `summary` is what refused it, in its own words; `reason` is the fuller text
 * the pass log carries, where there is one.
 */
export function refusalCauses(
  stage: PassStage, tier: Option,
  refused: { kind: OutcomeKind; summary: string; reason?: string; by: 'authority' | 'readiness' | 'admission' | 'dispatch'; actions: ActionId[]; windows?: WindowVerdict[] },
): BlockCause[] {
  const { kind, summary, by } = refused;
  const { runtime } = tier;
  const detail = `${tierLabel(tier)}: ${refused.reason ?? summary}`;
  if (kind === 'awaiting-approval') {
    const what = `${stage} on ${runtime}`;
    return [{ key: `no grant: ${what}`, detail, runtime, wait: { on: 'grant', what, grant: { stage, runtime, actions: refused.actions } } }];
  }
  const full = (refused.windows ?? []).filter((w) => !w.fits);
  if (kind === 'quota-waiting' && full.length > 0) {
    const endless = full.flatMap((w) => noKnownEnd(w, runtime) ?? []);
    if (endless.length > 0) return endless.map((e) => ({ key: `admission: ${e.key}`, detail: e.more ? `${detail} (${e.more})` : detail, runtime }));
    const what = full.map((w) => `the ${w.kind} window on ${runtime} resets at ${w.resetsAt}`).join(' and ');
    return [{ key: `admission: ${full.map((w) => w.kind).join(' and ')} window full on ${runtime}`, detail: `${detail} (${what})`, runtime, wait: { on: 'reset', what } }];
  }
  const refusedBy = {
    authority: `no authority on ${runtime}`, readiness: `${runtime} not ready`, admission: `admission on ${runtime}`, dispatch: `${runtime} did not take the run`,
  }[by];
  return [{ key: `${refusedBy}: ${causeKey(summary)}`, detail, runtime, ...(by === 'readiness' ? { unready: true as const } : {}) }];
}

/** What a stage found wrong with a run or its result, in the stage's own fixed words; `next` is what to do about it. */
export const stageCause = (key: string, tier: Option, next?: string): BlockCause => ({
  key, detail: `${tierLabel(tier)}: ${key}${next ? `. ${next}` : ''}`, runtime: tier.runtime,
});

/** The same causes, as options passed over before another one ran. */
export const passedOver = (causes: readonly BlockCause[] = []): BlockCause[] => causes.map((c) => ({ ...c, passedOver: true }));

/** Whether every option of an item is blocked only by something with a known end. */
export const waitsOnly = (causes: readonly BlockCause[] | undefined): boolean =>
  causes !== undefined && causes.length > 0 && causes.every((c) => c.wait !== undefined);
