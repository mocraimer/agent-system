import type { Reservation, SubscriptionPolicy } from '../core/admission.js';
import { reservedPercent, windowRoom } from '../core/admission.js';
import type { RuntimeId } from '../core/authority.js';
import type { RunRecord } from '../core/run.js';
import type { UsageReading } from '../core/usage.js';
import { ageSeconds, resetInstant, windowOf } from '../core/usage.js';
import type { Scorecard } from '../eval/scorecard.js';
import type { LoopPolicy, Tier } from '../loop/policy.js';
import { resolveStopLine, tierRowsOf } from '../loop/policy.js';
import type { LoopState, PassReport } from '../loop/supervisor.js';
import { trustReport } from '../loop/trust.js';
import type { StageName } from '../loop/types.js';
import { STAGES } from '../loop/types.js';
import type { LoopCurrent } from '../loop/current.js';
import type { Board, BoardItem } from './facts.js';
import type {
  HistoryPicture, ImprovePicture, LoopPicture, PassMark, PastRun, Pile, ProjectPicture, RunDetail, RunPicture, StationPicture, StoreFreshness, VariantPicture, WindowPicture,
} from './live.js';
import type { Pauses } from './pauses.js';
import { lastStage, rungOf } from './marks.js';
import type { Heard } from './tails.js';
import { TICK_MS } from './tails.js';
import type { VerdictRecord } from './verdicts.js';

/**
 * What the console's page draws, decided. Pure: everything comes in as data and
 * the only clock is the `now` passed in.
 */

/** A run record with what only its reader can tell. */
export interface RunFact {
  run: RunRecord;
  /** Recorded as running and its dispatcher is gone, as `core/run.ts` says. */
  lost: boolean;
  heard?: Heard;
}

const QUIET_MS = 10 * 60_000;

const DOES: Record<StageName, string> = {
  shape: 'writes a proposal for a ticket',
  assess: 'judges what may be granted',
  sweep: 'builds a granted ticket',
  review: 'reviews a pull request',
  fix: 'repairs what a review found',
  merge: 'merges into the base branch',
  close: 'closes merged tickets',
  release: 'releases what was merged',
  verify: 'checks a deployed release',
};

const isStage = (name: string | undefined): name is StageName => STAGES.some((s) => s.name === name);

/** The stage a run works for; none for an approved task, a CI repair or the improve stage. */
export function stageOf(run: RunRecord): StageName | undefined {
  const name = run.loop?.stage ?? /^loop-([a-z]+)/.exec(run.taskId)?.[1];
  return isStage(name) ? name : undefined;
}

function refOf(run: RunRecord): string | undefined {
  if (run.loop) return /^(?:PR )?#\d+$/.test(run.loop.item) ? run.loop.item : undefined;
  const pr = /^loop-(?:review|fix|merge)-pr(\d+)-/.exec(run.taskId)?.[1];
  if (pr) return `PR #${pr}`;
  const issue = /^loop-(?:sweep|shape(?:-review)?)-(\d+)(?:-|$)/.exec(run.taskId)?.[1];
  return issue ? `#${issue}` : undefined;
}

export const providerOf = (runtime: RuntimeId): RunPicture['provider'] =>
  runtime === 'claude-local' || runtime === 'claude-web' ? 'claude' : runtime === 'pi-local' || runtime === 'codex-cloud' ? 'openai' : 'other';

/** The model a run was given; what the runtime reported where it was left to the vendor. */
function modelOf(run: RunRecord): string {
  const { resolved, observed } = run.settings;
  return resolved.model !== 'vendor-default' || observed.model === 'unknown' ? resolved.model : observed.model;
}

const effortOf = (run: RunRecord): { effort?: string } =>
  (run.settings.resolved.effort === 'vendor-default' ? {} : { effort: run.settings.resolved.effort });

/** The provider's own time: `endedAt` is when the record was written, which recovery can do days later. */
function providerMs(run: RunRecord): number | undefined {
  const { dispatchStartedAt, providerEndedAt } = run.timing ?? {};
  const ms = dispatchStartedAt && providerEndedAt ? Date.parse(providerEndedAt) - Date.parse(dispatchStartedAt) : NaN;
  return ms >= 0 ? ms : undefined;
}

export function endOf({ run, lost }: RunFact, stopped: boolean): PastRun['end'] {
  if (run.status === 'running') return lost ? 'lost' : 'running';
  if (run.status === 'remote-uncertain') return 'uncertain';
  if (stopped) return 'stopped';
  return run.delivery?.status === 'delivered' ? 'confirmed' : 'unconfirmed';
}

/* -------------------------------------------------------------- usual time */

/** Past durations per stage and model, oldest first. */
export type UsualTimes = Map<string, Array<{ run: RunRecord; ms: number }>>;

const usualKey = (stage: StageName, run: RunRecord): string => `${stage}\0${modelOf(run)}`;

export function usualTimes(runs: RunRecord[]): UsualTimes {
  const out: UsualTimes = new Map();
  for (const run of [...runs].sort((a, b) => a.startedAt.localeCompare(b.startedAt))) {
    const stage = stageOf(run);
    const ms = run.status === 'running' ? undefined : providerMs(run);
    if (!stage || ms === undefined) continue;
    const key = usualKey(stage, run);
    out.set(key, [...(out.get(key) ?? []), { run, ms }]);
  }
  return out;
}

const median = (values: number[]): number => {
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
};

/* -------------------------------------------------------------------- runs */

export function runPicture(fact: RunFact, titles: Map<string, string>, usual: UsualTimes, now: Date): RunPicture {
  const { run, lost, heard } = fact;
  const stage = stageOf(run);
  const ref = refOf(run);
  const title = ref ? titles.get(ref) : undefined;
  const past = stage ? usual.get(usualKey(stage, run)) ?? [] : [];
  const stepless = run.runtime !== 'pi-local';
  const heardAt = heard?.lastHeardAt ?? run.startedAt;
  const state: RunPicture['state'] = lost ? 'lost'
    : run.status === 'remote-uncertain' ? 'uncertain'
      : stepless ? 'no-steps'
        // An ended run is not working; `end` says how it ended.
        : run.status !== 'running' || now.getTime() - Date.parse(heardAt) >= QUIET_MS ? 'quiet' : 'working';
  return {
    id: run.id,
    ...(ref ? { ref } : {}),
    ...(title ? { title } : {}),
    ...(stage ? { stage } : {}),
    provider: providerOf(run.runtime),
    model: modelOf(run),
    ...effortOf(run),
    startedAt: run.startedAt,
    ...(past.length >= 3 ? { usual: { ms: Math.round(median(past.map((p) => p.ms))), runs: past.length } } : {}),
    state,
    ...(heard?.lastHeardAt ? { lastHeardAt: heard.lastHeardAt } : {}),
    ...(state === 'working' && heard?.doing ? { doing: heard.doing } : {}),
    // The two runtimes whose adapter can signal a run on this machine.
    canStop: run.status === 'running' && !lost && (run.runtime === 'pi-local' || run.runtime === 'claude-local'),
  };
}

export function runDetail(
  fact: RunFact, ctx: { titles: Map<string, string>; usual: UsualTimes; stopped: Set<string>; files: string[]; now: Date },
): RunDetail {
  const { run, heard } = fact;
  const stage = stageOf(run);
  const endedAt = run.status === 'running' ? undefined : run.timing?.providerEndedAt;
  const past = (stage ? ctx.usual.get(usualKey(stage, run)) ?? [] : []).filter((p) => p.run.id !== run.id).slice(-30);
  const { requested, observed } = run.settings;
  const settingsText = (model: string, effort: string): string => (effort === 'unknown' ? model : `${model} · ${effort}`);

  // A pulse only where the whole stream was read: empty slices would otherwise claim silence nobody heard.
  let pulse: RunDetail['pulse'];
  const until = endedAt ? Date.parse(endedAt) : run.status === 'running' ? ctx.now.getTime() : undefined;
  if (run.runtime === 'pi-local' && heard?.whole && heard.ticks.size > 0 && until !== undefined) {
    const from = Math.floor(Date.parse(run.startedAt) / TICK_MS);
    const ticks = Math.max(1, Math.floor(until / TICK_MS) - from + 1);
    const width = Math.ceil(ticks / 60);
    const counts = new Array<number>(Math.ceil(ticks / width)).fill(0);
    for (const [tick, n] of heard.ticks) {
      const i = Math.floor((tick - from) / width);
      if (i >= 0 && i < counts.length) counts[i]! += n;
    }
    pulse = { sliceMs: width * TICK_MS, counts };
  }

  return {
    ...runPicture(fact, ctx.titles, ctx.usual, ctx.now),
    ...(endedAt ? { endedAt } : {}),
    end: endOf(fact, ctx.stopped.has(run.id)),
    ...(run.summary ? { summary: run.summary.slice(0, 2000) } : {}),
    past: past.map((p) => ({ id: p.run.id, ms: p.ms, end: endOf({ run: p.run, lost: false }, ctx.stopped.has(p.run.id)) })),
    ...(pulse ? { pulse } : {}),
    steps: heard?.steps ?? [],
    settings: {
      requested: settingsText(requested.model, requested.effort),
      ...(observed.model !== 'unknown' ? { ran: settingsText(observed.model, observed.effort) } : {}),
    },
    files: ctx.files,
    canRedispatch: run.status !== 'running' && ctx.files.includes('dispatch-request.json'),
  };
}

/* ----------------------------------------------------------------- project */

export interface LoopFacts {
  lastPass?: PassReport;
  streaks?: LoopState['streaks'];
  /** Set where a loop is armed for this repository. */
  armed?: { intervalSeconds: number };
  /** The live process holding this repository's loop lock. */
  pid?: number;
  /** That process's own record of the pass it is in, or of its wait. */
  current?: LoopCurrent;
  /** A file the loop's state is told from that cannot be read, and why. */
  unreadable?: string;
  /** The armed loops have not been read yet, so `armed` being absent says nothing. */
  armedUnread?: boolean;
}

export interface ProjectInput {
  id: string;
  name: string;
  repo: string;
  store: StoreFreshness;
  records: ProjectPicture['records'];
  recordsError?: string;
  damaged?: string[];
  board?: Board;
  policy?: LoopPolicy;
  /** This repository's runs recorded as running or remote-uncertain. */
  runs: RunFact[];
  usual: UsualTimes;
  paused: Pauses;
  loop: LoopFacts;
  passes: PassMark[];
  now: Date;
}

/** Oldest wait first; what has no date comes last. */
const byWait = (a: BoardItem, b: BoardItem): number => {
  const [x, y] = [a.since ? Date.parse(a.since) : Infinity, b.since ? Date.parse(b.since) : Infinity];
  return x === y ? a.number - b.number : x - y;
};

function pileOf(items: BoardItem[]): Pile | undefined {
  if (items.length === 0) return undefined;
  const sorted = [...items].sort(byWait);
  const first = sorted[0]!;
  return {
    count: sorted.length,
    ...(first.ask && sorted.every((i) => i.ask === first.ask) ? { ask: first.ask } : {}),
    ...(first.since ? { oldestAt: first.since } : {}),
    refs: sorted.map((i) => i.ref),
    ...(sorted.length === 1 ? { title: first.title } : {}),
  };
}

function loopPicture(input: ProjectInput): LoopPicture {
  const { lastPass, streaks, armed, pid, current, unreadable, armedUnread } = input.loop;
  const pass = current?.state === 'pass' ? current : undefined;
  const running = pid === undefined ? [] : input.runs.filter((f) => !f.lost && f.run.status === 'running' && f.run.dispatchOwner?.pid === pid);
  const state: LoopPicture['state'] = unreadable ? 'unknown'
    : pid !== undefined ? (pass || running.length > 0 ? 'in-pass' : 'between')
      : armed ? 'off' : armedUnread ? 'unknown' : 'not-armed';
  const threshold = Number(input.policy?.limits.get('stalled after passes')?.value);
  // With a file unread a stall could be a paused stage's.
  const stalled = unreadable ? [] : STAGES.map((s) => s.name).filter((s) => !input.paused[s] && (streaks?.[s] ?? 0) >= threshold);
  // The loop's own word for the next pass; without it, an armed loop's interval after its last one.
  const nextPassAt = current?.nextPassAt
    ?? (armed && lastPass ? new Date(Date.parse(lastPass.endedAt) + armed.intervalSeconds * 1000).toISOString() : undefined);
  return {
    state,
    ...(unreadable ? { error: unreadable } : {}),
    ...(pass?.startedAt ? { passStartedAt: pass.startedAt } : {}),
    // The record names the last stage taken up, while runs of earlier ones may go on for hours.
    stagesNow: STAGES.map((s) => s.name).filter((s) => (running.length > 0 ? running.some((f) => stageOf(f.run) === s) : s === pass?.stage)),
    ...(state === 'between' && nextPassAt ? { nextPassAt } : {}),
    ...(lastPass ? { lastPass: { endedAt: lastPass.endedAt, result: lastPass.classification, because: lastPass.because } } : {}),
    ...(stalled.length > 0
      ? { stall: { passes: Math.max(...stalled.map((s) => streaks![s]!)), stages: stalled, because: lastPass?.because ?? '' } } : {}),
  };
}

export function projectPicture(input: ProjectInput): ProjectPicture {
  const items = input.board?.items ?? [];
  const titles = new Map(items.map((i) => [i.ref, i.title]));
  // The board's own "Needs you": every one of them lands in a pile, a fault or a hold, so the counts agree.
  const needs = items.filter((i) => i.column === 'Needs you');
  const faults = needs.filter((i) => i.ask === 'read-fault');
  const held = items.filter((i) => i.held);
  const decisions = needs.filter((i) => !i.held && i.ask !== 'read-fault');
  const busy = new Set(input.runs.filter((f) => !f.lost).map((f) => refOf(f.run)));
  const runs = [...input.runs].sort((a, b) => a.run.startedAt.localeCompare(b.run.startedAt))
    .map((f) => runPicture(f, titles, input.usual, input.now));

  const blocked = new Map<string, { stage: StageName; reason: string }>();
  for (const stage of input.loop.lastPass?.stages ?? []) {
    for (const i of stage.items) {
      if (!isStage(stage.stage) || (i.decision !== 'blocked' && !i.blocked)) continue;
      const item = items.find((x) => x.ref === i.ref);
      if (!item || item.column === 'Needs you' || item.held || busy.has(i.ref)) continue;
      blocked.set(i.ref, { stage: stage.stage, reason: (i.blocked ?? i.reason).split('\n')[0]!.slice(0, 160) });
    }
  }
  const queued = items.filter((i) => i.station && i.column !== 'Needs you' && !i.held && !busy.has(i.ref) && !blocked.has(i.ref)).sort(byWait);

  const stop = input.policy?.defaultStopLine.value;
  const stopAfter = input.policy ? lastStage(input.policy, stop!) : undefined;
  const stations: StationPicture[] = STAGES.map(({ name }) => {
    const pile = pileOf(decisions.filter((i) => (i.station ?? 'sweep') === name));
    const hold = pileOf(held.filter((i) => i.station === name));
    return {
      stage: name,
      does: DOES[name],
      beyondStop: input.policy !== undefined && (rungOf(input.policy, name) ?? 0) > stop!,
      ...(input.paused[name] ? { paused: input.paused[name] } : {}),
      ...(pile ? { pile } : {}),
      ...(hold ? { held: hold } : {}),
      runs: runs.filter((r) => r.stage === name),
      queued: queued.filter((i) => i.station === name).map((i) => i.ref),
      blocked: [...blocked].filter(([, b]) => b.stage === name).map(([ref, b]) => ({ ref, title: titles.get(ref)!, reason: b.reason })),
    };
  });

  const oldest = [...needs].sort(byWait)[0];
  // With no board nothing is known of what waits, and a zero would claim it is.
  const counted = input.board ? {
    waiting: { count: needs.length, ...(oldest?.since ? { oldestAt: oldest.since, oldestRef: oldest.ref } : {}) },
    offTheLine: items.filter((i) => i.column === 'not in play' && !i.station && !i.held).length,
  } : {};
  const faultPile = pileOf(faults);
  return {
    id: input.id,
    name: input.name,
    repo: input.repo,
    store: input.store,
    records: input.records,
    ...(input.recordsError !== undefined ? { recordsError: input.recordsError } : {}),
    ...(input.damaged ? { damaged: input.damaged } : {}),
    loop: loopPicture(input),
    ...(stopAfter ? { stopAfter } : {}),
    stations,
    otherRuns: runs.filter((r) => !r.stage),
    ...(faultPile ? { faults: faultPile } : {}),
    passes: input.passes.slice(-40),
    ...counted,
  };
}

/* ----------------------------------------------------------------- windows */

export interface WindowInput {
  subscription: string;
  policy: SubscriptionPolicy;
  reading?: UsageReading;
  /** Why the reading is not the newest written. */
  error?: string;
  /** The reservations still holding room. */
  reservations: Reservation[];
}

export const subscriptionProvider = (subscription: string): WindowPicture['provider'] =>
  (subscription.startsWith('claude') ? 'claude' : subscription.startsWith('openai') ? 'openai' : 'other');

const tenth = (n: number): number => Math.round(n * 10) / 10;

/** One gauge per declared window that the newest reading carries. */
export function windowPictures(inputs: WindowInput[], now: Date): WindowPicture[] {
  return inputs.flatMap(({ subscription, policy, reading, reservations, error }) => !reading ? [] : policy.applicableWindows.flatMap((kind) => {
    const window = windowOf(reading, kind);
    if (!window) return [];
    const reserved = reservedPercent(reservations, kind);
    const room = windowRoom(policy, kind, window, reading.observedAt, reserved, now);
    const resets = window.resetsAt ? resetInstant(window.resetsAt, reading.observedAt) : undefined;
    return [{
      provider: subscriptionProvider(subscription),
      subscription,
      kind,
      usedPercent: window.usedPercent,
      limitPercent: tenth(room.ceilingPercent),
      reservedPercent: tenth(reserved),
      roomPercent: tenth(room.availablePercent),
      ...(resets ? { resetsAt: resets.toISOString() } : {}),
      readAt: reading.observedAt,
      stale: ageSeconds(reading, now.getTime()) > policy.maxReadingAgeSeconds,
      ...(error !== undefined ? { error } : {}),
    }];
  }));
}

/* ----------------------------------------------------------------- history */

/** The runs of a project that were alive between `from` and `to`, oldest first. A refused dispatch never ran. */
export function pastRuns(facts: RunFact[], stopped: Set<string>, from: number, to: number): PastRun[] {
  return facts
    .filter(({ run }) => run.runtimeDispatched !== false)
    .filter(({ run }) => {
      const ended = run.status === 'running' ? to : Date.parse(run.timing?.providerEndedAt ?? run.startedAt);
      return Date.parse(run.startedAt) <= to && ended >= from;
    })
    .sort((a, b) => a.run.startedAt.localeCompare(b.run.startedAt))
    .map((fact) => {
      const { run } = fact;
      const ref = refOf(run);
      const stage = stageOf(run);
      const endedAt = run.status === 'running' ? undefined : run.timing?.providerEndedAt;
      return {
        id: run.id,
        ...(ref ? { ref } : {}),
        ...(stage ? { stage } : {}),
        provider: providerOf(run.runtime),
        model: modelOf(run),
        ...effortOf(run),
        startedAt: run.startedAt,
        ...(endedAt ? { endedAt } : {}),
        end: endOf(fact, stopped.has(run.id)),
      };
    });
}

export interface HistoryInput {
  from: number;
  to: number;
  projects: Array<{ id: string; runs: RunFact[]; stopped: Set<string>; passes: PassMark[] }>;
  /** Each subscription as for its gauge, with the readings picked from the span, oldest first. */
  windows: Array<WindowInput & { readings: UsageReading[] }>;
}

export function historyPicture(input: HistoryInput): HistoryPicture {
  const { from, to } = input;
  return {
    from: new Date(from).toISOString(),
    to: new Date(to).toISOString(),
    projects: input.projects.map((p) => ({
      id: p.id,
      runs: pastRuns(p.runs, p.stopped, from, to),
      passes: p.passes.filter((m) => Date.parse(m.startedAt) >= from && Date.parse(m.startedAt) <= to),
    })),
    windows: input.windows.flatMap((w) => windowPictures([w], new Date(to)).map((gauge) => ({
      provider: gauge.provider,
      subscription: gauge.subscription,
      kind: gauge.kind,
      limitPercent: gauge.limitPercent,
      ...(gauge.resetsAt ? { resetsAt: gauge.resetsAt } : {}),
      points: w.readings.flatMap((r) => {
        const read = windowOf(r, gauge.kind);
        return read ? [[r.observedAt, read.usedPercent] as [string, number]] : [];
      }),
    }))),
  };
}

/* ----------------------------------------------------------------- improve */

export interface ImproveInput {
  id: string;
  repo: string;
  cards: Scorecard[];
  /** Every run record by id. */
  runs: Map<string, RunRecord>;
  lost: Set<string>;
  verdicts: VerdictRecord[];
  policy?: LoopPolicy;
  /** The open pull requests of the store. */
  pulls: Array<{ number: number; title: string; headRefName: string; createdAt?: string }>;
  paused?: { by: string; at: string };
  lastAt?: string;
  error?: string;
}

export function improvePicture(projects: ImproveInput[]): ImprovePicture {
  return { projects: projects.map(improveProject) };
}

/** The review stage runs on its ladder, at the efforts the size table gives; every other stage on its tier rows. */
function tiersNamed(policy: LoopPolicy | undefined, stage: StageName): Tier[] {
  if (!policy) return [];
  return stage === 'review' ? [...policy.reviewLadder, ...policy.effortBands] : policy.stageTiers.get(tierRowsOf(stage)) ?? [];
}

function improveProject(p: ImproveInput): ImprovePicture['projects'][number] {
  const stopped = new Set(p.cards.flatMap((c) => c.stops?.map((s) => s.runId) ?? []));
  const verdictOf = new Map<string, VerdictRecord>();
  // The operator's own word supersedes what their acts said; the two are never added together.
  for (const v of p.verdicts) if (!v.superseded && verdictOf.get(v.cardId)?.source !== 'explicit') verdictOf.set(v.cardId, v);

  const variants = new Map<StageName, Map<string, VariantPicture>>();
  for (const card of p.cards) {
    const stage = card.loop?.stage;
    if (!isStage(stage)) continue;
    const runs = card.runIds.map((id) => p.runs.get(id)).filter((r): r is RunRecord => r !== undefined && r.runtimeDispatched !== false)
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    for (const run of runs) {
      const prompt = card.settings.prompt?.digest.slice(0, 8);
      const key = JSON.stringify([providerOf(run.runtime), modelOf(run), effortOf(run).effort, prompt]);
      const ofStage = variants.get(stage) ?? new Map<string, VariantPicture>();
      variants.set(stage, ofStage);
      const variant = ofStage.get(key) ?? {
        provider: providerOf(run.runtime), model: modelOf(run), ...effortOf(run), ...(prompt ? { prompt } : {}),
        inUse: tiersNamed(p.policy, stage).some((t) => t.model === modelOf(run) && t.effort === run.settings.resolved.effort),
        marks: [],
      };
      ofStage.set(key, variant);
      // A card's verdict is about what it ended with, so it sits on the last attempt.
      const verdict = run === runs[runs.length - 1] ? verdictOf.get(card.id) : undefined;
      const ms = run.status === 'running' ? undefined : providerMs(run);
      variant.marks.push({
        run: run.id, at: run.startedAt,
        ...(refOf(run) ? { ref: refOf(run)! } : {}),
        ...(verdict ? { verdict: verdict.verdict, source: verdict.source } : {}),
        end: endOf({ run, lost: p.lost.has(run.id) }, stopped.has(run.id)),
        ...(ms !== undefined ? { ms } : {}),
      });
    }
  }

  const stages = STAGES.flatMap(({ name }) => {
    const of = variants.get(name);
    if (!of) return [];
    return [{
      stage: name,
      variants: [...of.values()].map((v) => {
        const marks = [...v.marks].sort((a, b) => a.at.localeCompare(b.at));
        const times = marks.flatMap((m) => (m.ms === undefined ? [] : [m.ms]));
        const shown = marks.slice(-60);
        return {
          ...v, ...(times.length > 0 ? { medianMs: Math.round(median(times)) } : {}),
          ...(marks.length > shown.length ? { total: marks.length } : {}), marks: shown,
        };
      }),
    }];
  });

  const trust = new Map<string, ImprovePicture['projects'][number]['trust'][number]>();
  if (p.policy) {
    for (const row of trustReport(p.cards, p.policy, p.repo)) {
      if (!isStage(row.stage)) continue;
      const labels = row.workType === 'untyped' || row.workType === 'tracking' ? [] : [`type:${row.workType}`];
      const of = trust.get(row.workType) ?? {
        workType: row.workType, stopAfter: lastStage(p.policy, resolveStopLine(p.policy, labels).rung) ?? STAGES[0].name, stages: [],
      };
      trust.set(row.workType, of);
      of.stages.push({ stage: row.stage, runs: row.runs, reviews: row.reviews, findings: row.findings, escalations: row.escalations });
    }
  }

  return {
    id: p.id,
    stages,
    proposals: p.pulls.filter((pr) => pr.headRefName.startsWith('improve/')).map((pr) => {
      const stage = /^improve\/([a-z]+)-/.exec(pr.headRefName)?.[1];
      return {
        ref: `PR #${pr.number}`, title: pr.title, url: `https://github.com/${p.repo}/pull/${pr.number}`,
        ...(isStage(stage) ? { stage } : {}), ...(pr.createdAt ? { openedAt: pr.createdAt } : {}),
      };
    }),
    ...(p.paused ? { paused: p.paused } : {}),
    ...(p.lastAt ? { lastAt: p.lastAt } : {}),
    ...(p.error !== undefined ? { error: p.error } : {}),
    trust: [...trust.values()],
  };
}
