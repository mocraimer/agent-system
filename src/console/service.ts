import { join } from 'node:path';
import { integrationBase } from '../core/floor.js';
import { listRuns } from '../core/run.js';
import { listScorecards } from '../eval/scorecard.js';
import type { Repo } from '../loop/git.js';
import { loopDir, readState } from '../loop/pass.js';
import type { LoopPolicy } from '../loop/policy.js';
import { parseStoreConfig, STORE_CONFIG_PATH } from '../loop/policy.js';
import { useMarkerPrefix } from '../loop/markers.js';
import { loadQueueRules } from '../loop/queues.js';
import type { QueueRules } from '../loop/queues.js';
import type { Board, CoordinatorFacts } from './facts.js';
import { buildBoard, referencedNumbers, runsInFlight } from './facts.js';
import { readPauses } from './pauses.js';
import { consoleRecords } from './records.js';
import type { Records } from './records.js';
import type { SnapshotRead, SnapshotSource, StoreSnapshot } from './snapshot.js';
import { GhSnapshotSource, LastGoodSnapshot } from './snapshot.js';

/** Where the console reads one target repository from. */
/** How long the console waits for one git command, a fetch included, before it calls the read failed. */
export const GIT_READ_LIMIT_MS = 30_000;

export interface ConsoleTarget {
  repo: Repo;
  slug: string;
  /** The branch policy and queue rules are read from: the store's pull-request base. */
  base: string;
  snapshots: LastGoodSnapshot;
}

export async function consoleTarget(repo: Repo, source?: SnapshotSource): Promise<ConsoleTarget> {
  const slug = await repo.slug();
  return {
    repo,
    slug,
    base: integrationBase(slug),
    snapshots: new LastGoodSnapshot(source ?? new GhSnapshotSource(slug), join(loopDir(slug), 'console-snapshot.json')),
  };
}

export function coordinatorFacts(slug: string, records: Records = { runs: listRuns(), scorecards: listScorecards() }): CoordinatorFacts {
  const lastPass = readState(slug).lastPass;
  const scorecards = records.scorecards.filter((c) => c.repo === slug);
  const linked = new Set(scorecards.flatMap((c) => c.runIds));
  return {
    runsInFlight: runsInFlight(records.runs.filter((r) => r.repo === slug || (r.repo === undefined && linked.has(r.id)))),
    scorecards,
    ...(lastPass ? { lastPass } : {}),
    paused: readPauses(slug),
  };
}

/** The live policy: the store configuration on the fetched base branch, as the loop reads it. */
export async function livePolicy(target: ConsoleTarget, requireFresh = false): Promise<LoopPolicy> {
  // Reading the board offline can use the last fetched policy; an action cannot.
  if (requireFresh) await target.repo.fetch([target.base]);
  else await target.repo.fetch([target.base]).catch(() => undefined);
  return fetchedPolicy(target);
}

/** The policy on the base branch as last fetched: no network. */
async function fetchedPolicy(target: ConsoleTarget): Promise<LoopPolicy> {
  const ref = `origin/${target.base}`;
  const commit = await target.repo.revParse(ref);
  const policy = parseStoreConfig(await target.repo.show(ref, STORE_CONFIG_PATH), `${STORE_CONFIG_PATH} at ${ref} ${commit}`);
  useMarkerPrefix(policy.protocol.markerPrefix.value);
  return policy;
}

/** What a board is built from besides the coordinator's records: the part that costs git and GitHub. */
export interface BoardInputs {
  /** The store from GitHub, or its last good read. */
  read: SnapshotRead;
  policy: LoopPolicy;
  rules: QueueRules;
  /** Commit whose queue rules were loaded; a later base move invalidates their decision. */
  baseSha: string;
  /** Set when the base branch could not be fetched, so the policy is the last fetched one. */
  fetchError?: unknown;
}

async function policyInputs(target: ConsoleTarget): Promise<Pick<BoardInputs, 'policy' | 'rules' | 'baseSha'>> {
  const policy = await fetchedPolicy(target);
  const baseSha = await target.repo.revParse(`origin/${target.base}`);
  return { policy, baseSha, rules: await loadQueueRules(target.repo, baseSha, policy.protocol.markerPrefix.value) };
}

/** The inputs on disk: the last good snapshot and the policy as last fetched. Undefined with no snapshot yet. */
export async function savedInputs(target: ConsoleTarget): Promise<BoardInputs | undefined> {
  const snapshot = target.snapshots.last();
  return snapshot ? { read: { snapshot }, ...await policyInputs(target) } : undefined;
}

/** A new read: the base branch fetched, and the store from GitHub beside it. */
export async function loadInputs(target: ConsoleTarget, extra: { issues: number[]; pulls: number[] } = { issues: [], pulls: [] }): Promise<BoardInputs> {
  let fetchError: unknown;
  const policy = async () => {
    await target.repo.fetch([target.base]).catch((err: unknown) => { fetchError = err; });
    return policyInputs(target);
  };
  const store = async () => {
    const referenced = referencedNumbers((await consoleRecords()).scorecards.filter((c) => c.repo === target.slug));
    return target.snapshots.refresh({ issues: [...referenced.issues, ...extra.issues], pulls: [...referenced.pulls, ...extra.pulls] });
  };
  // Both are let finish: a store read left running would write its snapshot under the next one.
  const [rules, read] = await Promise.allSettled([policy(), store()]);
  if (rules.status === 'rejected') throw rules.reason;
  if (read.status === 'rejected') throw read.reason;
  return { ...rules.value, read: read.value, ...(fetchError !== undefined ? { fetchError } : {}) };
}

export interface BoardRead {
  board: Board;
  policy: LoopPolicy;
  rules: QueueRules;
  /** Commit whose queue rules were loaded; a later base move invalidates their decision. */
  baseSha: string;
  /** The snapshot the board was built from, fresh or last good. */
  snapshot?: StoreSnapshot;
}

/** The board over these inputs and these records. `saved` when the snapshot is an earlier process's, so nothing is derived from it. */
export function boardOf(target: ConsoleTarget, inputs: BoardInputs, records: Records, saved = false): BoardRead {
  const { read, policy, rules, baseSha } = inputs;
  const board = buildBoard({ read, coordinator: coordinatorFacts(target.slug, records), rules, policy, saved });
  return { board, policy, rules, baseSha, ...(read.snapshot ? { snapshot: read.snapshot } : {}) };
}

/** One refresh: policy and rules from the base branch, the store from GitHub (or its last good read), and the coordinator's records. */
export async function readBoard(target: ConsoleTarget, extra: { issues: number[]; pulls: number[] } = { issues: [], pulls: [] }, requireFresh = false): Promise<BoardRead> {
  const inputs = await loadInputs(target, extra);
  if (requireFresh && inputs.fetchError !== undefined) throw inputs.fetchError;
  return boardOf(target, inputs, await consoleRecords());
}
