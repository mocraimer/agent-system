import { RUN_UNCONFIRMED } from './context.js';
import { GRANT_AGAIN } from './grant.js';
import { createHash } from 'node:crypto';
import { STATUS_MARKER, carries, fenced, loopComment, loopText, loopTexts, parseFaultMarker, renderFaultMarker } from './markers.js';
import type { LoopAccount, LoopComment } from './markers.js';
import { EVERY_PASS } from './github.js';
import type { Store } from './github.js';
import type { Unsent } from './unsent.js';
import type { Fault, HeldBy, Item, PassStage, RuntimeProbe, Sighting, StageName, StagePlan } from './types.js';
import { reasonKey, waitsOnly } from './causes.js';
import type { BlockCause, MissingGrant } from './causes.js';

export type Classification = 'idle-empty' | 'waiting' | 'blocked' | 'progress' | 'stalled' | 'breach';

export interface StageCounts {
  /** Items the stage had work for this pass: dispatched, blocked, or left waiting for a grant's free slot. */
  queue: number;
  dispatched: number;
  produced: number;
  blocked: number;
  /** Items not started, with a reason — waiting on a person, a rule, a grant's free slot, or the next pass. */
  waiting: number;
}

export interface ItemReport extends HeldBy {
  ref: string;
  stopLine?: number;
  stopLineSource?: string;
  decision: 'dispatch' | 'skip' | 'blocked';
  reason: string;
  result?: string;
  produced?: boolean;
  /** A dispatch refused by readiness or authority after planning. */
  blocked?: string;
  /** What blocked each option the item tried, keyed for the stall rule. */
  causes?: BlockCause[];
}

export interface StageReport {
  stage: PassStage;
  rung: string;
  counts: StageCounts;
  items: ItemReport[];
  notes: string[];
  /** Items the stage could not read this pass, so it says nothing about them. */
  unread?: string[];
  /** The stage did not look at its queue this pass: the operator paused it. */
  notRun?: true;
}

export interface PassReport {
  passId: string;
  repo: string;
  dryRun: boolean;
  startedAt: string;
  endedAt: string;
  classification: Classification;
  /** Why the pass got its classification, in one line. */
  because: string;
  stages: StageReport[];
  faults: Fault[];
}

export interface FaultRecord {
  fingerprint: string;
  issue: number;
  title: string;
  firstSeen: string;
  lastSeen: string;
  count: number;
  /** Consecutive complete passes that could have shown this fault and did not. Cleared when the fault reappears. */
  consecutiveAbsent?: number;
  /** For a runtime fault, what to ask the runtime before its absence counts. */
  probe?: RuntimeProbe;
  /** For a stall, where its cause was last seen, with the places before that which waited then. An older build kept none. */
  seenOn?: Sighting[];
}

/** What the loop remembers between passes, kept in its state directory. */
export interface LoopState {
  repo: string;
  passes: number;
  /** Consecutive passes each stage had work and produced nothing. */
  streaks: Partial<Record<PassStage, number>>;
  faults: Record<string, FaultRecord>;
  lastPass?: PassReport;
  /** When the improve stage last ran for real. */
  lastImprove?: string;
  /** The Needs-you refs the last pass saw, to tell a transition from a wait that was already known. */
  needsYou?: string[];
  /** Grants some stage was found to be missing, kept until a pass finds them issued. */
  missingGrants?: MissingGrant[];
  /** Set once the operator has been messaged that the loop's account cannot be read, until a pass reads it again. */
  accountOutageSent?: boolean;
}

export function emptyState(repo: string): LoopState {
  return { repo, passes: 0, streaks: {}, faults: {} };
}

export function countStage(plan: StagePlan): StageCounts {
  const counts: StageCounts = { queue: 0, dispatched: 0, produced: 0, blocked: 0, waiting: 0 };
  for (const item of plan.items) {
    if (item.decision.kind === 'skip') { counts.waiting++; continue; }
    counts.queue++;
    // Still queued work, so a grant that never frees up shows as a stall rather than passing unseen.
    if (item.result?.waiting) counts.waiting++;
    else if (item.decision.kind === 'blocked' || item.result?.blocked) counts.blocked++;
    else counts.dispatched++;
    if (item.result?.produced) counts.produced++;
  }
  return counts;
}

/** What holds an item: what its dispatch met, or what planning met where nothing was dispatched. */
function heldOf({ decision, result }: Item): HeldBy {
  const { heldBy }: HeldBy = result ?? (decision.kind === 'blocked' ? decision : {});
  return heldBy ? { heldBy } : {};
}

export function stageReport(plan: StagePlan): StageReport {
  return {
    stage: plan.stage,
    rung: plan.rung ? `${plan.rung.number} ${plan.rung.name}` : '-',
    counts: countStage(plan),
    items: plan.items.map((item) => ({
      ref: item.ref,
      ...(item.stopLine ? { stopLine: item.stopLine.rung, stopLineSource: item.stopLine.line } : {}),
      decision: item.decision.kind,
      reason: item.decision.kind === 'dispatch' ? item.decision.detail : item.decision.reason,
      ...heldOf(item),
      ...(item.result ? { result: item.result.summary, produced: item.result.produced, ...(item.result.blocked ? { blocked: item.result.blocked } : {}) } : {}),
      ...causesOf(item),
    })),
    notes: plan.notes,
    ...(plan.unplanned || plan.unread ? { unread: [...(plan.unplanned ?? []).map((n) => `PR #${n}`), ...(plan.unread ?? [])] } : {}),
  };
}

function causesOf(item: StagePlan['items'][number]): Pick<ItemReport, 'causes'> {
  const causes = item.result?.causes ?? (item.decision.kind === 'blocked' ? item.decision.causes : undefined);
  return causes && causes.length > 0 ? { causes } : {};
}

/**
 * The causes an item stalls on: each of its options' that has no known end, or
 * what its reason keeps from pass to pass when it carries none. An option passed
 * over before another one ran is not among them.
 */
function stallCauses(item: ItemReport): Array<Pick<BlockCause, 'key' | 'runtime'>> {
  const open = (item.causes ?? []).filter((c) => c.wait === undefined && !c.passedOver);
  return open.length > 0 ? open : [{ key: reasonKey(item.blocked ?? item.result ?? item.reason) }];
}

/** An item still to be done that something without a known end holds back. */
const isOpen = (i: ItemReport): boolean => i.decision !== 'skip' && !i.produced && !waitsOnly(i.causes);

/** What holds a stuck stage: each cause by its key, with the items it holds and where it was seen. */
function stageCauses(s: StageReport): Map<string, { items: ItemReport[]; seenOn: Sighting[] }> {
  const byCause = new Map<string, { items: ItemReport[]; seenOn: Sighting[] }>();
  if (!isStuck(s)) return byCause;
  for (const item of s.items.filter(isOpen)) {
    for (const { key, runtime } of stallCauses(item)) {
      const cause = byCause.get(key) ?? { items: [], seenOn: [] };
      if (!cause.items.includes(item)) cause.items.push(item);
      cause.seenOn = sightings(cause.seenOn, [{ item: item.ref, ...(runtime ? { runtime } : {}) }]);
      byCause.set(key, cause);
    }
  }
  return byCause;
}

const sightings = (...lists: Array<readonly Sighting[] | undefined>): Sighting[] =>
  [...new Map(lists.flatMap((l) => l ?? []).map((s) => [`${s.item} ${s.runtime ?? ''}`, s])).values()];

const stallSubject = (stage: PassStage, cause: string): string => `${stage} stage — ${cause}`;

/** One line per item, and under it one line per option it tried, for a fault's evidence. */
function itemEvidence(items: ItemReport[]): string {
  return items.map((i) => [
    `${i.ref}: ${i.result ?? i.reason}`,
    ...(i.causes && i.causes.length > 0 ? [...new Set(i.causes.map((c) => `  - ${c.detail}`))] : i.blocked ? [`  - ${i.blocked}`] : []),
  ].join('\n')).join('\n');
}

/** A block whose every cause has a known end, said as what it waits for; options that wait on the same thing say it once. */
const waitText = (item: ItemReport): string => [...new Set((item.causes ?? [])
  .map((c) => (c.wait?.on === 'grant' ? `no grant for ${c.wait.what}` : c.wait?.what ?? c.detail)))]
  .join('; ');

/** What holds an item beside runtimes that are not ready, in the words its own issue or wait would use. */
function besidesUnready(item: ItemReport): string {
  const others = (item.causes ?? []).filter((c) => !c.unready);
  const said = [...new Set(others.map((c) => (c.wait ? waitText({ ...item, causes: [c] }) : c.key)))];
  return said.length > 0 ? `; its other options: ${said.join('; ')}` : '';
}

/**
 * A stage's items without the causes a runtime fault already explains. A runtime that
 * cannot start is reported once, in its own issue; counting it toward a stall would
 * repeat its cause in every stage. An item that something else holds too keeps that, and
 * one that nothing else holds is left out. This is the only place that rule lives.
 */
function withoutRuntimeFaults(s: StageReport, faults: Fault[]): StageReport {
  const broken = faults.filter((f) => f.stage === 'runtime').map((f) => f.subject);
  const items = s.items.flatMap((i) => {
    if (!i.heldBy?.some((runtime) => broken.includes(runtime))) return [i];
    const causes = (i.causes ?? []).filter((c) => !(c.unready && c.runtime !== undefined && broken.includes(c.runtime)));
    return causes.length > 0 ? [{ ...i, causes }] : [];
  });
  return { ...s, items };
}

/**
 * Advance each stage's streak and classify the pass.
 *
 * A breach outranks everything: something ran that the policy forbids. A stall
 * is a stage that has had work for `stallAfter` passes running and produced
 * nothing. A technical blocker or read error is blocked; unfinished attempts
 * and human waits are waiting. A block whose every cause has a known end — a
 * usage window whose reset will let the job in, a grant the operator issues —
 * is waiting too, and leaves the stage's streak where it was; so does a stage
 * that did not run, or whose items only a runtime fault holds. Each cause of a stall is its own fault, listing every item
 * it holds, so a second cause that comes and goes leaves the first one's issue
 * alone. Only produced work is progress, and a pass with no items or faults is
 * idle-empty.
 */
export function classify(
  stages: StageReport[], faults: Fault[], previous: LoopState['streaks'], stallAfter: number, dryRun = false,
): { classification: Classification; because: string; streaks: LoopState['streaks']; stalls: Fault[] } {
  const streaks: LoopState['streaks'] = { ...previous };
  const stalls: Fault[] = [];
  const stalledBecause: string[] = [];
  for (const s of stages) {
    if (s.notRun) continue;
    const own = withoutRuntimeFaults(s, faults);
    const stuck = isStuck(own);
    const open = own.items.filter(isOpen);
    // An item the stage could not read is neither done nor seen to wait, so it leaves the streak alone.
    if (!stuck && (s.counts.produced > 0 || !s.unread)) streaks[s.stage] = 0;
    else if (open.length === 0) streaks[s.stage] = previous[s.stage] ?? 0;
    else streaks[s.stage] = (previous[s.stage] ?? 0) + 1;
    if (stuck && open.length > 0 && streaks[s.stage]! >= stallAfter) {
      const byCause = stageCauses(own);
      for (const cause of [...byCause.keys()].sort()) {
        const { items, seenOn } = byCause.get(cause)!;
        const detail = `${items.length} item(s) waited ${streaks[s.stage]} consecutive passes with nothing produced`;
        stalls.push({ stage: s.stage, kind: 'stalled', subject: stallSubject(s.stage, cause), detail, evidence: itemEvidence(items.map((i) => s.items.find((whole) => whole.ref === i.ref) ?? i)), seenOn });
        stalledBecause.push(`${s.stage} stage ${detail} (${cause})`);
      }
    }
  }
  const breaches = faults.filter((f) => f.kind === 'breach');
  if (breaches.length > 0) {
    return { classification: 'breach', because: breaches.map((b) => `${b.subject}: ${b.detail}`).join('; '), streaks, stalls };
  }
  if (stalls.length > 0) {
    return { classification: 'stalled', because: stalledBecause.join('; '), streaks, stalls };
  }
  const blocked = stages.flatMap((s) => s.items
    .filter((i) => (i.decision === 'blocked' || i.blocked !== undefined) && !waitsOnly(i.causes))
    // The status comment carries this line, and a runtime's own words belong in its fault's fenced evidence.
    .map((i) => `${s.stage} ${i.ref}: ${i.heldBy ? `waits on ${i.heldBy.join(' and ')}, not ready${besidesUnready(i)}` : i.result ?? i.reason}`));
  blocked.push(...faults.filter((f) => f.kind === 'error').map((f) => `${f.stage} ${f.subject}: ${f.detail}`));
  if (blocked.length > 0) return { classification: 'blocked', because: blocked.join('; '), streaks, stalls };
  const worked = stages.filter((s) => s.counts.queue > 0);
  if (worked.some((s) => s.counts.produced > 0)) {
    return {
      classification: 'progress',
      because: dryRun
        ? `dry run — would dispatch ${worked.map((s) => `${s.stage} ${s.counts.dispatched}`).join('; ')}`
        : worked.map((s) => `${s.stage} ${s.counts.produced}/${s.counts.queue} produced`).join(', '),
      streaks,
      stalls,
    };
  }
  const waiting = stages.map((s) => ({ ...s, items: s.items.filter((i) => !/^assessment current\b|^no (merged release pull request|ticket .*since the last release|ticket in this release)/.test(i.reason)) })).filter((s) => s.items.length > 0);
  if (waiting.length > 0) {
    const said = (i: ItemReport): string => (waitsOnly(i.causes) ? `${i.ref} waiting: ${waitText(i)}` : `${i.ref} ${i.result ?? i.reason}`);
    return { classification: 'waiting', because: waiting.map((s) => `${s.stage}: ${s.items.map(said).join('; ')}`).join('; '), streaks, stalls };
  }
  return { classification: 'idle-empty', because: 'every stage\'s queue was empty', streaks, stalls };
}

/** A stage with work that produced none of it. */
const isStuck = (s: StageReport): boolean => s.counts.queue > 0 && s.counts.produced === 0;

/** What a pass that did not report a fault says about it. */
export interface FaultReading {
  /** `seen`: its cause is there, not yet for enough passes to report. `silent`: it could not have shown. */
  as: 'seen' | 'silent' | 'absent';
  /** Where the cause is, or was and now waits. */
  seenOn: Sighting[];
}

/**
 * Read an open fault against a pass.
 *
 * A pass counts toward closing a stall unless its stage did not run, or produced
 * nothing while an item the cause was seen on still shows that cause, waits on
 * the runtime it was seen on, or could not be read. A wait elsewhere says nothing about this cause, and
 * may never end. An error or breach is about one item, and waits with it. A stage
 * the configuration no longer has cannot run again, so its faults count too.
 */
export function readFault(record: FaultRecord, stages: StageReport[], started: boolean, configured: (stage: string) => boolean): FaultReading {
  const [, stage, kind, subject] = FAULT_TITLE.exec(record.title) ?? [];
  const reads = (as: FaultReading['as'], seenOn: Sighting[] = []): FaultReading => ({ as, seenOn });
  if (stage === undefined) return reads('absent');
  if (!started) return reads('silent', record.seenOn);
  if (stage === 'setup') return reads('absent');
  const ran = stages.find((s) => s.stage === stage && !s.notRun);
  if (!ran) return configured(stage) ? reads('silent', record.seenOn) : reads('absent');
  // A cause with no runtime comes of the item's step as a whole, so only an item with nothing left but waits hides it.
  const hides = (at: Sighting): boolean => ran.unread?.includes(at.item) === true || ran.items.some((i) => i.ref === at.item && i.decision !== 'skip' && !i.produced
    && (at.runtime === undefined ? waitsOnly(i.causes) : (i.causes ?? []).some((c) => c.wait !== undefined && c.runtime === at.runtime)));
  if (kind !== 'stalled') return reads(hides({ item: subject! }) ? 'silent' : 'absent');
  if (ran.counts.produced > 0 || (!isStuck(ran) && !ran.unread)) return reads('absent');
  const hidden = (record.seenOn ?? []).filter(hides);
  const now = [...stageCauses(ran)].find(([key]) => faultFingerprint({ stage: ran.stage, kind, subject: stallSubject(ran.stage, key) }) === record.fingerprint);
  if (now) return reads('seen', sightings(now[1].seenOn, hidden));
  return hidden.length > 0 ? reads('silent', record.seenOn) : reads('absent');
}

export function faultFingerprint(fault: Pick<Fault, 'stage' | 'kind' | 'subject'>): string {
  return createHash('sha256').update(`${fault.stage}\n${fault.kind}\n${fault.subject}`).digest('hex').slice(0, 32);
}

/** The fault's issue title, cut to the 256 characters GitHub takes; the issue's body carries the whole subject. */
export function faultTitle(fault: Fault): string {
  const title = `[loop] ${fault.stage} ${fault.kind}: ${fault.subject}`;
  return title.length > 256 ? `${title.slice(0, 255)}…` : title;
}

/** `faultTitle` read back. A record keeps its title and not its parts, and one written by an older build has no more. */
const FAULT_TITLE = /^\[loop\] (\S+) (breach|stalled|error): (.*)$/;

function faultBody(fault: Fault, fingerprint: string, record: { firstSeen: string; lastSeen: string; count: number }, passId: string): LoopComment {
  return loopComment({ opening: [renderFaultMarker(fingerprint)], text: [
    `The coordinator's loop found a **${fault.kind}** in its ${fault.stage} stage.`,
    '',
    `- Item: ${fault.subject}`,
    `- What: ${fault.detail}`,
    `- First seen: ${record.firstSeen}`,
    `- Last seen: ${record.lastSeen}, pass ${passId}`,
    `- Seen in ${record.count} pass(es)`,
    '',
    'Evidence:',
    '',
    fenced(fault.evidence),
    '',
    'The loop updates this issue while the fault recurs and opens no second one for it. It closes this issue automatically after 2 consecutive complete passes in which the fault is absent; a pass that could not have shown it does not count.',
    ...(fault.probe ? ['Each pass starts the runtime once to ask, whether or not it has work for it, and counts the fault absent only when the runtime answers or the store configuration no longer names it.'] : []),
  ] });
}

/**
 * One issue per fault fingerprint. A fault already on record updates its issue;
 * one whose issue a person closed is a new occurrence and gets a new issue.
 *
 * When `isCompletePass` is true (neither dry-run nor stage-restricted), a fault not
 * reported is read against the pass (`readFault`). Absent, its `consecutiveAbsent` count
 * goes up, and at 2 the loop closes its issue with one closing comment. Seen, the count
 * starts again. Silent, it stays.
 * A runtime fault is absent only in a pass that `repaired` says showed it gone.
 */
export async function reportFaults(
  store: Store, state: LoopState, faults: Fault[], passId: string, now: string, labels: string[], isCompletePass: boolean,
  /** The login the loop posts as; without it no fault issue can be told from a forgery, so none is written. */
  account: LoopAccount | undefined,
  read: (record: FaultRecord) => FaultReading = () => ({ as: 'absent', seenOn: [] }),
  repaired: (probe: RuntimeProbe) => boolean = () => true,
): Promise<string[]> {
  const log: string[] = [];
  if (account === undefined) {
    return ['supervisor: fault issues not written: the account the loop posts as is unknown, so its own fault issues cannot be told from anyone else\'s'];
  }
  /** True when `issue` is still the loop's own open issue for this fault. */
  const ownFaultIssue = (issue: { state: string; body: string; author?: string } | undefined, fingerprint: string): boolean => {
    const own = issue ? loopText(issue, account) : undefined;
    return own !== undefined && issue!.state.toUpperCase() === 'OPEN' && parseFaultMarker(own) === fingerprint;
  };
  const seen = new Set<string>();
  for (const fault of faults) {
    const fingerprint = faultFingerprint(fault);
    if (seen.has(fingerprint)) continue;
    seen.add(fingerprint);
    const known = state.faults[fingerprint];
    // Places it was seen before that wait now stay on the record, whether its issue is updated or opened anew.
    const seenOn = fault.seenOn ? { seenOn: sightings(fault.seenOn, known && read(known).seenOn) } : {};
    if (known) {
      if (ownFaultIssue(await store.issue(known.issue), fingerprint)) {
        const next: FaultRecord = { ...known, lastSeen: now, count: known.count + 1, consecutiveAbsent: 0, ...seenOn, ...(fault.probe ? { probe: fault.probe } : {}) };
        await store.updateIssueBody(known.issue, faultBody(fault, fingerprint, next, passId));
        state.faults[fingerprint] = next;
        log.push(`fault: updated #${known.issue} (${faultTitle(fault)}), seen ${next.count} time(s)`);
        continue;
      }
    }
    const record: FaultRecord = { fingerprint, issue: 0, title: faultTitle(fault), firstSeen: now, lastSeen: now, count: 1, consecutiveAbsent: 0, ...seenOn, ...(fault.probe ? { probe: fault.probe } : {}) };
    const issueNum = await store.createIssue({ title: faultTitle(fault), body: faultBody(fault, fingerprint, record, passId), labels });
    record.issue = issueNum;
    state.faults[fingerprint] = record;
    log.push(`fault: opened #${issueNum} (${faultTitle(fault)})`);
  }

  // Close issues for faults that have been absent from consecutive complete passes.
  if (isCompletePass) {
    for (const [fingerprint, record] of Object.entries(state.faults)) {
      if (seen.has(fingerprint)) continue; // fault was present this pass; already handled above
      if (record.probe && !repaired(record.probe)) continue;
      const reading = read(record);
      if (reading.as === 'silent') continue;
      if (reading.as === 'seen') { state.faults[fingerprint] = { ...record, consecutiveAbsent: 0, seenOn: reading.seenOn }; continue; }
      const absent = (record.consecutiveAbsent ?? 0) + 1;
      if (absent >= 2) {
        if (ownFaultIssue(await store.issue(record.issue), fingerprint)) {
          await store.createComment(record.issue, loopComment({ opening: [renderFaultMarker(fingerprint)], text: [
            `This fault has not appeared in the last ${absent} consecutive complete passes and is considered cleared.`,
            `Last seen: ${record.lastSeen}.`,
            'Closing as cleared.',
          ] }));
          await store.closeIssue(record.issue);
          log.push(`fault: closed #${record.issue} (${record.title}) — absent ${absent} pass(es)`);
        }
        delete state.faults[fingerprint];
      } else {
        state.faults[fingerprint] = { ...record, consecutiveAbsent: absent };
      }
    }
  }

  return log;
}

/** The missing grants this pass's items are waiting for. */
export const grantsMet = (stages: StageReport[]): MissingGrant[] => stages.flatMap((s) => s.items.flatMap((i) => (i.causes ?? [])
  .flatMap((c) => (c.wait?.on === 'grant' && !c.passedOver ? [c.wait.grant] : []))));

/** The one status comment on the status-home tracking issue. */
export function renderStatus(report: PassReport, state: LoopState, tracking: number, mention?: string, unsent: readonly Unsent[] = []): LoopComment {
  const waitingOn = (stage: StageName, match: RegExp): string[] => report.stages
    .filter((s) => s.stage === stage)
    .flatMap((s) => s.items.filter((i) => i.decision === 'skip' && match.test(i.reason)).map((i) => i.ref));
  const changed = report.stages.filter((s) => s.stage === 'sweep').flatMap((s) => s.items.filter((i) => i.decision === 'skip' && i.reason.endsWith(GRANT_AGAIN)));
  // A pull request says it in its own status comment.
  const lost = report.stages.flatMap((s) => s.items.filter((i) => i.ref.startsWith('#') && i.decision === 'skip' && i.reason.includes(RUN_UNCONFIRMED) && !changed.includes(i)));
  const faults = Object.values(state.faults).sort((a, b) => b.lastSeen.localeCompare(a.lastSeen)).slice(0, 3);
  const noGrant = [...new Set((state.missingGrants ?? []).map((g) => `${g.stage} on ${g.runtime}`))].sort();
  return loopComment({ opening: [STATUS_MARKER], text: [
    `## Loop status — ${report.classification}`,
    '',
    ...(mention ? [mention, ''] : []),
    `Pass ${report.passId} at ${report.endedAt} on ${report.repo}: **${report.classification}** — ${report.because}.`,
    '',
    '| Stage | Rung | Queue | Dispatched | Produced | Blocked | Waiting |',
    '|---|---|---:|---:|---:|---:|---:|',
    ...report.stages.map((s) => `| ${s.stage} | ${s.rung} | ${s.counts.queue} | ${s.counts.dispatched} | ${s.counts.produced} | ${s.counts.blocked} | ${s.counts.waiting} |`),
    '',
    '### Waiting on a person',
    '',
    `- Proposals awaiting \`shaped\`: ${list(waitingOn('shape', /^proposal current/))}`,
    `- Shape questions awaiting a person's answer: ${list(waitingOn('shape', /^waiting on a person's answer/))}`,
    `- Assessments awaiting \`auto\` decisions: ${list(waitingOn('assess', /^assessment current/))}`,
    `- Tickets changed after \`auto\` was applied: ${list(changed.map((i) => i.ref))}`,
    ...changed.map((i) => `  - ${i.ref}: ${i.reason}`),
    `- Runs nobody has confirmed stopped: ${list(lost.map((i) => i.ref))}`,
    ...lost.map((i) => `  - ${i.ref}: ${i.reason}`),
    `- Reviewed pull requests awaiting a human decision: ${list(waitingOn('merge', /stop-line|person merges|HUMAN/))}`,
    `- Merged tickets to check and close: ${list(waitingOn('close', /^merged/))}`,
    `- Stages with no grant (stage on runtime): ${list(noGrant)}`,
    '',
    '### Last three faults',
    '',
    ...(faults.length === 0 ? ['None recorded.'] : faults.map((f) => `- #${f.issue} ${f.title} — last seen ${f.lastSeen}, ${f.count} pass(es)`)),
    '',
    ...(unsent.length === 0 ? [] : ['### Not posted', '', ...unsentLines(unsent).map((l) => `- ${l}`), '']),
    `This comment is updated in place each pass on #${tracking}. The full pass log is \`agentsys status --repo <path>\` on the operator's machine.`,
  ] });
}

/** What GitHub's rate limit kept the loop from posting, for the operator to find: a count, where, and the newest few. */
export function unsentLines(unsent: readonly Unsent[]): string[] {
  if (unsent.length === 0) return [];
  return [
    `${unsent.length} text(s) GitHub's rate limit turned away, kept under \`unsent/\` in the loop's state directory (docs/OPERATING.md says what to do with them)`,
    ...unsent.slice(-3).reverse().map((u) => `${u.what}: \`${u.file}\``),
  ];
}

const list = (refs: string[]): string => (refs.length === 0 ? 'none' : refs.join(', '));

/** Update the loop's own status comment in place, or post it the first time; another account's copy is never edited. */
export async function postStatus(store: Store, tracking: number, body: LoopComment, account: LoopAccount): Promise<number> {
  const existing = loopTexts(await store.comments(tracking), account).filter((c) => carries(c, STATUS_MARKER));
  const current = existing[existing.length - 1];
  if (current) {
    await store.updateComment(current.id, body, EVERY_PASS);
    return current.id;
  }
  return store.createComment(tracking, body, EVERY_PASS);
}

/** The pass log: what each stage saw, decided and did, and why it did nothing when it did nothing. */
export function renderPassLog(report: PassReport): string {
  const lines = [`pass ${report.passId} ${report.dryRun ? '(dry run) ' : ''}on ${report.repo} started ${report.startedAt}`];
  for (const s of report.stages) {
    const c = s.counts;
    lines.push(`== ${s.stage} (rung ${s.rung}) queue=${c.queue} dispatched=${c.dispatched} produced=${c.produced} blocked=${c.blocked} waiting=${c.waiting}`);
    if (s.items.length === 0) lines.push('   (queue empty)');
    for (const i of s.items) {
      const stop = i.stopLine !== undefined ? `  stop-line ${i.stopLine} [${i.stopLineSource}]` : '';
      lines.push(`   ${i.ref}${stop}`);
      lines.push(`      → ${i.decision}: ${i.reason}`);
      if (i.result) lines.push(`      ⇒ ${i.result}`);
    }
    for (const n of s.notes) lines.push(`   ${n}`);
  }
  for (const f of report.faults) {
    lines.push(`fault ${f.kind} in ${f.stage}: ${f.subject} — ${f.detail}`);
    // Asked with nothing to dispatch, a runtime has no item whose reason would say it.
    if (f.stage === 'runtime') lines.push(...f.evidence.split('\n').map((l) => `   ${l}`));
  }
  lines.push(`pass ${report.passId}: ${report.classification} — ${report.because}`);
  return lines.join('\n');
}
