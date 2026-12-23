import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DispatchInput, DispatchResult, RuntimeAdapter, RuntimeCapabilities } from '../adapters/types.js';
import type { RuntimeId } from '../core/authority.js';
import type { UsageResult } from '../core/usage.js';
import type { UsageEstimate, WindowVerdict } from '../core/admission.js';
import type { AuthorityDecision, DispatchRequest } from '../core/authority.js';
import type { Outcome } from '../core/outcome.js';
import type { DispatchCommandResult, DispatchTaskInput } from '../commands.js';
import type { LoopRecord, RepairInput, ReviewInput } from '../eval/scorecard.js';
import type { CommitMarks, Repo } from './git.js';
import { NotWritten } from './github.js';
import type { Comment, Issue, PullCommit, PullRequest, PullReview, ReviewThread, Store, WorkflowRun, WriteOptions } from './github.js';
import type { TextHistory, TicketText } from './grant.js';
import { assertApplicable, assertRemovable, assertSubject, AUTO_LABEL } from './labels.js';
import type { LabelSubject } from './labels.js';
import {
  LOOP_SIGNATURE, loopAccountNamed, loopText, renderAcceptedMarker, renderAppliedMarker, renderFixMarker, renderReviewAgainMarker, renderReviewMarker, useMarkerPrefix,
} from './markers.js';
import type { LoopAccount, LoopText } from './markers.js';
import type { QueueRules } from './queues.js';
import type { LoopCommands, RetainedReview, ReviewedState } from './types.js';

/**
 * Test fixtures for the loop, for a made-up repository, `example-org/larkspur`.
 * The store configuration below uses made-up rungs and tiers so that no test
 * restates a real table, and a test that passes against it proves the loop read
 * the file.
 */
export function fixtureStoreConfig(overrides: {
  defaultRung?: number; typeRows?: string[]; effortRows?: string[]; stageRows?: string[]; limitRows?: string[]; effortBandRows?: string[];
  protocolRows?: string[]; releaseCheckRows?: string[];
} = {}): string {
  return [
    '# Fixture store configuration',
    '',
    '## Stop-lines',
    '',
    '### The rungs',
    '',
    '| Rung | Name | Reached when |',
    '|---|---|---|',
    '| 0 | proposal | p |',
    '| 1 | granted | g |',
    '| 2 | pr-open | o |',
    '| 3 | reviewed | r |',
    '| 4 | clean | c |',
    '| 5 | dev | d |',
    '| 6 | release | l |',
    '| 7 | verified | v |',
    '',
    '### Stop-line by type',
    '',
    '| Type | Stop-line |',
    '|---|---|',
    ...(overrides.typeRows ?? ['| `type:bug` | 3 |', '| `type:chore` | 2 |']),
    `| default — anything else | ${overrides.defaultRung ?? 1} |`,
    '',
    '### Stop-line by effort',
    '',
    '| Effort | Stop-line |',
    '|---|---|',
    ...(overrides.effortRows ?? []),
    '',
    '### Stage tiers',
    '',
    '| Stage | Runtime | Model | Effort | Five-hour % | Weekly % |',
    '|---|---|---|---|---|---|',
    ...(overrides.stageRows ?? [
      '| shape | claude-local | model-shape | low | 1 | 1 |',
      '| assess | claude-local | model-assess | low | 1 | 1 |',
      '| sweep | claude-local | model-sweep | low | 1 | 1 |',
      '| fix | claude-local | model-fix | low | 1 | 1 |',
      '| check | claude-local | model-check | low | 1 | 1 |',
    ]),
    '',
    '### Loop limits',
    '',
    '| Setting | Value |',
    '|---|---|',
    '| stalled after passes | 2 |',
    '| shape runs per pass | 1 |',
    '| fix rounds per pull request | 2 |',
    '| status home | effort:home |',
    '| close merged tickets labelled | auto |',
    ...(overrides.limitRows ?? []),
    '',
    '### Review ladder',
    '',
    '| Author | Order | Runtime | Model | Effort | Five-hour % | Weekly % |',
    '|---|---|---|---|---|---|---|',
    '| claude | 1 | pi-local | model-other-1 | high | 0 | 1 |',
    '| claude | 2 | pi-local | model-other-2 | high | 0 | 1 |',
    '| claude | 3 | claude-local | model-same | high | 1 | 1 |',
    '| pi | 1 | claude-local | model-same | high | 1 | 1 |',
    '',
    ...(overrides.effortBandRows ? [
      '### Review effort by size',
      '',
      '| Runtime | Model | Effort | Up to lines | Up to files | Five-hour % | Weekly % |',
      '|---|---|---|---|---|---|---|',
      ...overrides.effortBandRows,
      '',
    ] : []),
    '## The coordinator\'s protocol',
    '',
    '### Coordinator protocol',
    '',
    '| Setting | Value |',
    '|---|---|',
    ...(overrides.protocolRows ?? [
      `| marker prefix | ${FIXTURE_MARKER_PREFIX} |`,
      '| release branch | main |',
      '| deploy workflow | Deploy |',
      '| deploy scope command | node scripts/agent-system/resolve-deploy-scope.mjs {deploy-jobs} {deploy-workflow} |',
    ]),
    '',
    '### Release checks',
    '',
    '| Check | Runs in | Command | Env files | Timeout minutes | Other exits |',
    '|---|---|---|---|---|---|',
    ...(overrides.releaseCheckRows ?? [
      '| verify-production | base | node scripts/agent-system/verify-production.mjs --commit {commit} --components {scope.components} --status {scope.status} --note {scope.reason} --out {scratch}/verification.json | - | 10 | blocked |',
      '| check-live-surfaces | base | node scripts/agent-system/check-live-surfaces.mjs | - | 10 | blocked |',
      '| web e2e | deployed/web | npm run test:e2e | web/.env.e2e, api/.env | 60 | fail |',
    ]),
    '',
  ].join('\n');
}

/**
 * The fixture repository's marker prefix, as its store configuration states it. Set
 * on import, so a marker a test renders before any pass reads the policy is the
 * one the pass will look for.
 */
export const FIXTURE_MARKER_PREFIX = 'larkspur';
useMarkerPrefix(FIXTURE_MARKER_PREFIX);

export const SHA = (seed: string): string => createHash('sha1').update(seed).digest('hex');

export class FakeRepo implements Repo {
  readonly path = '/fixture/repo';
  worktrees = new Set<string>();
  added: string[] = [];
  constructor(public storeConfig = fixtureStoreConfig(), public heads: Record<string, string> = {}) {}
  slugName = 'example-org/larkspur';
  slug(): Promise<string> { return Promise.resolve(this.slugName); }
  /** What was fetched, one entry a call; a ref in `unfetchable` fails its call, as git does. */
  fetched: string[][] = [];
  unfetchable = new Set<string>();
  fetch(refs: string[]): Promise<void> {
    this.fetched.push(refs);
    return refs.some((r) => this.unfetchable.has(r)) ? Promise.reject(new Error('fatal: could not find remote ref')) : Promise.resolve();
  }
  /** Further files at every ref, by path; the store configuration is always present. */
  files = new Map<string, string>();
  show(_ref: string, file: string): Promise<string> {
    if (file === 'tickets/store-config.md') return Promise.resolve(this.storeConfig);
    const content = this.files.get(file);
    return content !== undefined ? Promise.resolve(content) : Promise.reject(new Error(`no fixture file ${file}`));
  }
  has(_ref: string, file: string): Promise<boolean> {
    return Promise.resolve(file === 'tickets/store-config.md' || this.files.has(file));
  }
  revParse(ref: string, dir?: string): Promise<string> { return Promise.resolve(this.heads[dir ? `${dir}:${ref}` : ref] ?? SHA(ref)); }
  log(): Promise<Array<{ sha: string; message: string }>> { return Promise.resolve([]); }
  /** What `changeSize` answers, for one head or for all; without an answer it fails, as an unreadable diff does. */
  size?: { lines: number; files: number };
  sizes = new Map<string, { lines: number; files: number }>();
  sized: Array<{ base: string; head: string; leaveOut: readonly string[] }> = [];
  changeSize(base: string, head: string, leaveOut: readonly string[]): Promise<{ lines: number; files: number }> {
    this.sized.push({ base, head, leaveOut });
    const size = this.sizes.get(head) ?? this.size;
    return size ? Promise.resolve(size) : Promise.reject(new Error('fatal: bad revision'));
  }
  addWorktree(dir: string): Promise<void> { this.worktrees.add(dir); this.added.push(dir); return Promise.resolve(); }
  removeWorktree(dir: string): Promise<void> { this.worktrees.delete(dir); return Promise.resolve(); }
  /** No fixture run changes a file; `keep-work.test.ts` uses a real worktree. */
  snapshot(): Promise<string> { return Promise.resolve(SHA('tree')); }
  writePatch(): Promise<void> { return Promise.reject(new Error('no fixture run changes a file')); }
  commitMarks(): Promise<CommitMarks> { return Promise.resolve({ head: SHA('head'), stashes: [], logged: 0, others: [] }); }
  keepCommits(): Promise<{ refs: string[]; unsure: boolean }> { return Promise.resolve({ refs: [], unsure: false }); }
  setAside(): Promise<void> { return Promise.reject(new Error('no fixture run changes a file')); }
}

export interface Write { kind: string; target: number; body?: string }

/** A commit as the store lists it, with the time GitHub reports it was committed. */
export function commitAt(oid: string, committedDate: string, message = 'feat: x\n\nCo-Authored-By: Claude Opus 5 <noreply@anthropic.com>'): PullCommit {
  return { oid, message, committedDate };
}

/** The login the fixture loop posts as. */
export const LOOP_ACCOUNT = loopAccountNamed('operator');

/** When the fixtures' `auto` labels were applied. */
export const GRANTED_AT = '2026-09-10T12:00:00Z';

/** An in-memory store that records every write. */
export class FakeStore implements Store {
  readonly repo = 'example-org/larkspur';
  issues: Issue[] = [];
  pulls: PullRequest[] = [];
  closedPulls: PullRequest[] = [];
  commentsBy = new Map<number, Comment[]>();
  reviewThreadsBy = new Map<number, ReviewThread[]>();
  /** The reviews submitted on each pull request; `reviewsError` makes the read fail instead. */
  pullReviewsBy = new Map<number, PullReview[]>();
  reviewsError?: string;
  commitsBy = new Map<number, PullCommit[]>();
  /** The heads force-pushes took off each pull request, oldest first. */
  replacedHeadsBy = new Map<number, string[]>();
  /** What `commitsAbove` lists for a head: the commits a branch at that head added to its base. */
  addedAtHead = new Map<string, string[]>();
  /** Who applied each label, by pull request then label; `labelActorError` makes the read fail instead. */
  labelActors = new Map<number, Map<string, string>>();
  labelActorError?: string;
  /** When set, the force-push history reads fail with this message. */
  historyError?: string;
  branchHeads = new Map<string, string>();
  runs: Array<WorkflowRun & { workflow: string; branch: string }> = [];
  writes: Write[] = [];
  /** The login the loop posts as; every comment and issue the store writes is authored by it. */
  account = LOOP_ACCOUNT;
  /** When set, resolving the loop's account fails with this message. */
  accountError?: string;
  private nextId = 1000;

  addIssue(issue: Partial<Issue> & { number: number }): Issue {
    const full: Issue = { title: `issue ${issue.number}`, state: 'OPEN', updatedAt: 't', labels: [], assignees: [], body: '', author: 'operator', ...issue };
    this.issues.push(full);
    return full;
  }
  addPull(pr: Partial<PullRequest> & { number: number; headRefOid: string }, commitMessage = 'feat: x\n\nCo-Authored-By: Claude Opus 5 <noreply@anthropic.com>'): PullRequest {
    const full: PullRequest = { title: `pr ${pr.number}`, headRefName: `ticket/${pr.number}`, sameRepo: true, baseRefName: 'dev', isDraft: false, body: '', author: 'someone', labels: [], state: 'OPEN', ...pr };
    this.pulls.push(full);
    this.commitsBy.set(pr.number, [{ oid: pr.headRefOid, message: commitMessage }]);
    return full;
  }
  addComment(number: number, body: string, author = 'operator', trusted = true): Comment {
    const c: Comment = { id: this.nextId++, body, author, createdAt: new Date().toISOString(), trusted };
    this.commentsBy.set(number, [...(this.commentsBy.get(number) ?? []), c]);
    return c;
  }

  viewerLogin(): Promise<LoopAccount> { return this.accountError ? Promise.reject(new Error(this.accountError)) : Promise.resolve(this.account); }
  // Copies, as GitHub's answers are: what a test changes later is not what a stage read before.
  listOpenIssues(): Promise<Issue[]> { return Promise.resolve(this.issues.filter((i) => i.state === 'OPEN').map((i) => structuredClone(i))); }
  issue(n: number): Promise<Issue | undefined> { return Promise.resolve(structuredClone(this.issues.find((i) => i.number === n))); }
  issueState(n: number): Promise<'OPEN' | 'CLOSED' | 'UNKNOWN'> {
    const found = this.issues.find((i) => i.number === n);
    return Promise.resolve(found ? (found.state === 'OPEN' ? 'OPEN' : 'CLOSED') : 'UNKNOWN');
  }
  comments(n: number): Promise<Comment[]> { return Promise.resolve(structuredClone(this.commentsBy.get(n) ?? [])); }
  /** Issues opened by someone outside the repository; every other issue counts as a collaborator's. */
  outsiders = new Set<number>();
  openedByCollaborator(n: number): Promise<boolean> { return Promise.resolve(!this.outsiders.has(n)); }
  labelActor(n: number, label: string): Promise<string | undefined> {
    return this.labelActorError ? Promise.reject(new Error(this.labelActorError)) : Promise.resolve(this.labelActors.get(n)?.get(label));
  }
  /** What happened to a ticket's text and labels. Without an entry, the operator applied `auto` and nobody edited since. */
  histories = new Map<number, TextHistory>();
  /** When set, reading the history of a ticket's text fails with this message. */
  historyReadError?: string;
  /** How many times the granted tickets were read, together and one by one. */
  textReads = { all: 0, one: 0 };
  /** The labels put on or taken off through the store, as GitHub's event history keeps them; a test's own `histories` entry stands in for it. */
  labelEvents = new Map<number, TextHistory['events'][number][]>();
  private labelled(n: number, type: 'labeled' | 'unlabeled', labels: string[]): void {
    this.labelEvents.set(n, [...(this.labelEvents.get(n) ?? []), ...labels.map((label) => ({ type, label, actor: this.account, at: new Date().toISOString() }))]);
  }
  private textOf(i: Issue): TicketText {
    const history = this.histories.get(i.number) ?? { openedBy: i.author ?? this.account, openedByCollaborator: !this.outsiders.has(i.number), events: [...(i.labels.includes(AUTO_LABEL) ? [{ type: 'labeled' as const, label: AUTO_LABEL, actor: this.account, at: GRANTED_AT }] : []), ...(this.labelEvents.get(i.number) ?? [])], edits: [], renames: [] };
    return { ...history, number: i.number, title: i.title, body: i.body, labels: [...i.labels] };
  }
  grantedTickets(): Promise<TicketText[]> {
    this.textReads.all++;
    if (this.historyReadError) return Promise.reject(new Error(this.historyReadError));
    return Promise.resolve(this.issues.filter((i) => i.state === 'OPEN' && i.labels.includes(AUTO_LABEL)).map((i) => this.textOf(i)));
  }
  ticketText(n: number): Promise<TicketText | undefined> {
    this.textReads.one++;
    if (this.historyReadError) return Promise.reject(new Error(this.historyReadError));
    const found = this.issues.find((i) => i.number === n);
    return Promise.resolve(found && this.textOf(found));
  }

  /** Record who applied a label, as the store's event history would. */
  setLabelActor(n: number, label: string, actor: string): void {
    this.labelActors.set(n, new Map([...(this.labelActors.get(n) ?? []), [label, actor]]));
  }
  reviewThreads(n: number): Promise<ReviewThread[]> { return Promise.resolve([...(this.reviewThreadsBy.get(n) ?? [])]); }
  pullReviews(n: number): Promise<PullReview[]> {
    return this.reviewsError ? Promise.reject(new Error(this.reviewsError)) : Promise.resolve([...(this.pullReviewsBy.get(n) ?? [])]);
  }
  listOpenPulls(): Promise<PullRequest[]> { return Promise.resolve(this.pulls.filter((p) => p.state === 'OPEN').map((p) => structuredClone(p))); }
  pull(n: number): Promise<PullRequest> {
    const found = [...this.pulls, ...this.closedPulls].find((p) => p.number === n);
    return found ? Promise.resolve(structuredClone(found)) : Promise.reject(new Error(`no fixture pull request #${n}`));
  }
  pullsFromHead(branch: string): Promise<PullRequest[]> { return Promise.resolve([...this.pulls, ...this.closedPulls].filter((p) => p.sameRepo && p.headRefName === branch)); }
  mergedPulls(base: string, head?: string, since?: string): Promise<PullRequest[]> {
    this.mergedSince.push(since);
    return Promise.resolve(this.closedPulls.filter((p) => p.state === 'MERGED' && p.baseRefName === base && (!head || (p.sameRepo && p.headRefName === head))
      && (!since || Date.parse(p.mergedAt ?? '') >= Date.parse(since.slice(0, 10)))));
  }
  /** The `since` each mergedPulls call asked for. */
  mergedSince: Array<string | undefined> = [];
  openPulls(base: string, head: string): Promise<PullRequest[]> { return Promise.resolve(this.pulls.filter((p) => p.state === 'OPEN' && p.baseRefName === base && p.sameRepo && p.headRefName === head)); }
  pullCommits(n: number): Promise<PullCommit[]> { return Promise.resolve(this.commitsBy.get(n) ?? []); }
  replacedPullHeads(n: number): Promise<string[]> {
    return this.historyError ? Promise.reject(new Error(this.historyError)) : Promise.resolve([...(this.replacedHeadsBy.get(n) ?? [])]);
  }
  commitsAbove(_base: string, head: string): Promise<string[]> {
    return this.historyError ? Promise.reject(new Error(this.historyError)) : Promise.resolve([...(this.addedAtHead.get(head) ?? [])]);
  }
  branchHead(b: string): Promise<string> { return Promise.resolve(this.branchHeads.get(b) ?? this.pulls.find((p) => p.headRefName === b)?.headRefOid ?? SHA(b)); }
  runsForCommit(b: string, sha: string): Promise<Array<WorkflowRun & { workflow: string }>> { return Promise.resolve(this.runs.filter((r) => r.branch === b && r.headSha === sha)); }
  runJobs(): Promise<Array<{ name: string; conclusion: string | null }>> { return Promise.resolve([]); }

  async createComment(n: number, body: string, how?: WriteOptions): Promise<number> {
    if (how?.still && !await how.still()) throw new NotWritten('not written');
    this.writes.push({ kind: 'comment', target: n, body });
    return Promise.resolve(this.addComment(n, body, this.account).id);
  }
  async updateComment(id: number, body: string, how?: WriteOptions): Promise<void> {
    if (how?.still && !await how.still()) throw new NotWritten('not written');
    this.writes.push({ kind: 'update-comment', target: id, body });
    for (const list of this.commentsBy.values()) for (const c of list) if (c.id === id) Object.assign(c, { body, editedAt: new Date().toISOString() });
    return Promise.resolve();
  }
  deleteComment(id: number): Promise<void> {
    this.writes.push({ kind: 'delete-comment', target: id });
    for (const [n, list] of this.commentsBy) this.commentsBy.set(n, list.filter((c) => c.id !== id));
    return Promise.resolve();
  }
  createIssue(input: { title: string; body: string; labels: string[] }): Promise<number> {
    const number = this.nextId++;
    this.writes.push({ kind: 'issue', target: number, body: input.body });
    this.addIssue({ number, title: input.title, body: input.body, labels: input.labels, author: this.account });
    return Promise.resolve(number);
  }
  updateIssueBody(n: number, body: string): Promise<void> {
    this.writes.push({ kind: 'update-issue', target: n, body });
    const found = this.issues.find((i) => i.number === n);
    if (found) found.body = body;
    return Promise.resolve();
  }
  createPull(input: { base: string; head: string; title: string; body: string }): Promise<number> {
    const number = this.nextId++;
    this.writes.push({ kind: 'pull', target: number, body: input.body });
    this.pulls.push({ number, title: input.title, headRefName: input.head, sameRepo: true, headRefOid: SHA(input.head), baseRefName: input.base, isDraft: false, body: input.body, author: 'operator', labels: [], state: 'OPEN' });
    return Promise.resolve(number);
  }
  updatePullBody(n: number, body: string): Promise<void> { this.writes.push({ kind: 'update-pull', target: n, body }); return Promise.resolve(); }
  /** As GitHub does for the real store: the number decides what it is, not the caller. */
  private confirmSubject(on: LabelSubject): void {
    const pull = this.pulls.some((p) => p.number === on.number);
    if (pull || this.issues.some((i) => i.number === on.number)) assertSubject(on, pull);
  }
  async addLabel(on: LabelSubject, label: string): Promise<void> {
    assertApplicable(label, on.kind);
    this.confirmSubject(on);
    const n = on.number;
    this.writes.push({ kind: 'add-label', target: n, body: label });
    const item = this.pulls.find((p) => p.number === n) ?? this.issues.find((i) => i.number === n);
    if (item && !item.labels.includes(label)) { item.labels = [...item.labels, label]; this.labelled(n, 'labeled', [label]); }
  }
  async addLabels(n: number, labels: string[]): Promise<void> {
    this.writes.push({ kind: 'add-labels', target: n, body: labels.join(',') });
    const item = this.pulls.find((p) => p.number === n) ?? this.issues.find((i) => i.number === n);
    if (item) { item.labels = [...new Set([...item.labels, ...labels])]; this.labelled(n, 'labeled', labels); }
  }
  async removeLabel(on: LabelSubject, label: string): Promise<void> {
    assertRemovable(label, on.kind);
    this.confirmSubject(on);
    return this.removeOperatorLabel(on.number, label);
  }
  removeOperatorLabel(n: number, label: string): Promise<void> {
    this.writes.push({ kind: 'remove-label', target: n, body: label });
    const item = this.pulls.find((p) => p.number === n) ?? this.issues.find((i) => i.number === n);
    if (item) { item.labels = item.labels.filter((l) => l !== label); this.labelled(n, 'unlabeled', [label]); }
    return Promise.resolve();
  }
  closeIssue(n: number, reason: 'completed' | 'not planned' = 'completed'): Promise<void> {
    this.writes.push({ kind: 'close', target: n, body: reason });
    const found = this.issues.find((i) => i.number === n);
    if (found) found.state = 'CLOSED';
    return Promise.resolve();
  }
  removeAssignees(n: number, logins: string[]): Promise<void> {
    this.writes.push({ kind: 'unassign', target: n, body: logins.join(',') });
    const found = this.issues.find((i) => i.number === n);
    if (found) found.assignees = found.assignees.filter((a) => !logins.includes(a));
    return Promise.resolve();
  }
  merges: Array<{ number: number; head: string }> = [];
  mergePull(n: number, head: string): Promise<void> {
    this.writes.push({ kind: 'merge', target: n });
    this.merges.push({ number: n, head });
    return Promise.resolve();
  }
}

/**
 * The repository's queue rules, reduced to what the loop's tests exercise.
 * The real ones are the target repository's modules; these only have to be
 * consistent enough to drive a stage.
 */
export function fixtureRules(): QueueRules {
  const labels = (i: Issue): string[] => i.labels;
  const hash = (body: string): string => createHash('sha256').update(String(body ?? '').trim()).digest('hex');
  const ALL = Symbol('all');
  const inEffort = (i: Issue, e: string | symbol): boolean => (e === ALL ? labels(i).some((l) => l.startsWith('effort:')) : labels(i).includes(e as string));
  return {
    SHAPE_MARKER: '<!-- fixture-shape -->',
    shapeable: (issues) => issues.filter((i) => !labels(i).includes('shaped') && !labels(i).includes('effort') && i.assignees.length === 0 && !labels(i).includes('question') && !labels(i).includes('escalated')),
    issueBodyHash: hash,
    readShapeFingerprint: (b) => /<!-- fixture-fp:([0-9a-f]{64}) -->/.exec(b)?.[1] ?? null,
    renderShapeFingerprint: (h) => `<!-- fixture-fp:${h} -->`,
    MARKER: '<!-- fixture-assessment -->',
    CLAIM_MARKER: '<!-- fixture-claim -->',
    LOOP_CLAIM_LINE: 'Claimed by: fixture-loop',
    ALL_EFFORTS: ALL,
    isClaim: (b) => b.includes('<!-- fixture-claim -->') && b.includes('Claimed by: fixture-loop'),
    trackingIssue: (issues, effort) => {
      const found = issues.filter((i) => labels(i).includes('effort') && labels(i).includes(effort));
      if (found.length !== 1) throw new Error(`no single tracking issue for ${effort}`);
      return found[0]!;
    },
    dependsOn: (body) => [...String(body ?? '').matchAll(/Depends on: #(\d+)/g)].map((m) => Number(m[1])),
    candidates: (issues, effort) => issues.filter((i) => inEffort(i, effort) && !labels(i).includes('effort') && !labels(i).includes('auto')),
    eligible: (issues) => issues,
    decide: ({ issues, effortLabel, priorComment, devHead }) => {
      const cands = issues.filter((i) => labels(i).includes(effortLabel) && !labels(i).includes('effort') && !labels(i).includes('auto'));
      const fp = hash(`${devHead}${cands.map((c) => c.number).join(',')}`);
      const before = /<!-- fixture-afp:([0-9a-f]{64}) -->/.exec(priorComment ?? '')?.[1];
      const tracking = issues.find((i) => labels(i).includes('effort') && labels(i).includes(effortLabel))!;
      return { shouldRun: before !== fp, reason: before === fp ? 'unchanged' : 'moved', fingerprint: fp, trackingNumber: tracking.number, candidateNumbers: cands.map((c) => c.number) };
    },
    renderFingerprint: (h) => `<!-- fixture-afp:${h} -->`,
  };
}

export interface ScriptedDispatch {
  input: DispatchTaskInput;
}

/**
 * Loop commands with every coordinator path scripted. `onDispatch` decides what
 * each dispatch returns and may write the run's output file.
 */
export class FakeCommands implements LoopCommands {
  dispatched: DispatchTaskInput[] = [];
  /** The dispatches a runtime actually started, which is what the run store would hold. */
  ran: DispatchTaskInput[] = [];
  refuse = new Set<string>();
  unready = new Set<string>();
  deniedActions = new Set<string>();
  /** Runtimes no grant covers, so a stage's other option is the one that can start. */
  deniedRuntimes = new Set<string>();
  /** Runtimes whose grant has no dispatch left in its window, which authority answers before it counts attempts. */
  fullGrants = new Set<string>();
  /** The refusal a denied runtime's authority check gives; the real one's text when a test feeds it. */
  denySummary = (action: string): string => `no grant covers ${action}`;
  /** Scripted admission refusals by runtime: the reason and window verdicts a real preview returns. */
  admission = new Map<string, { reason: string; windows: WindowVerdict[] }>();
  loops: Array<{ taskId: string; record: Partial<LoopRecord>; runId?: string }> = [];
  /** Completed review runs the run store holds, by pull request. */
  retained = new Map<number, Array<RetainedReview & ReviewedState>>();
  attestedDescriptions = new Map<string, { reviewCommentAtAttestation?: number; round?: number; bodyDigest?: string }>();
  reviews: Array<{ taskId: string; input: ReviewInput }> = [];
  repairs: Array<{ taskId: string; input: RepairInput }> = [];
  running = new Set<string>();
  /** When set, a task that ran this many times is refused as out of attempts, as the coordinator refuses it. */
  permittedAttempts?: number;
  /** Task ids with a run nobody has confirmed stopped. */
  uncertain = new Set<string>();
  execs: Array<{ command: string; args: string[] }> = [];
  execResult: (command: string, args: string[]) => { code: number | null; stdout: string; stderr: string } = () => ({ code: 0, stdout: 'ok', stderr: '' });
  constructor(public onDispatch: (input: DispatchTaskInput) => DispatchCommandResult | Promise<DispatchCommandResult> = completed) {}

  dispatch(input: DispatchTaskInput): Promise<DispatchCommandResult> {
    this.dispatched.push(input);
    if (this.refuse.has(input.runtime)) return Promise.resolve(refusedByAdmission(input));
    return Promise.resolve(this.onDispatch(input)).then((result) => {
      const sent = !(result.outcome.kind === 'checks-failed' && result.outcome.promptNotSent === true);
      if (result.runtimeDispatched && result.outcome.kind !== 'quota-waiting' && sent) this.ran.push(input);
      return result;
    });
  }
  authorize(req: DispatchRequest): AuthorityDecision {
    const denied = req.actions.find((a) => this.deniedActions.has(a)) ?? (this.deniedRuntimes.has(req.runtime) ? req.actions[0] : undefined);
    if (denied) return { allowed: false, outcome: { kind: 'awaiting-approval', taskId: req.taskId, summary: this.denySummary(denied), nextAction: 'grant it' } };
    if (this.fullGrants.has(req.runtime)) return { allowed: false, outcome: { kind: 'refused', taskId: req.taskId, summary: 'Grant grant_fixture has used 40 of 40 dispatches in its 24h window.', nextAction: 'wait' } };
    const { used } = this.attempts(req);
    if (this.permittedAttempts !== undefined && used >= this.permittedAttempts) {
      return { allowed: false, outcome: { kind: 'attempts-exhausted', taskId: req.taskId, summary: `Task has used ${used} of ${this.permittedAttempts} permitted attempts.`, nextAction: 'review them' } };
    }
    if (this.uncertain.has(req.taskId)) {
      return { allowed: false, outcome: { kind: 'remote-uncertain', taskId: req.taskId, summary: 'Task already has 1 run(s) in flight; its limit is 1.', nextAction: 'recover' } };
    }
    return { allowed: true, authority: { type: 'grant', id: 'grant_fixture', version: 1 }, limits: { maxAttempts: 3, maxConcurrentRuns: 1, maxPaidCallUsd: 0 } };
  }
  attempts(req: DispatchRequest): { used: number; permitted?: number; unconfirmed: boolean } {
    return {
      used: this.ran.filter((i) => i.taskId === req.taskId).length,
      ...(this.permittedAttempts !== undefined ? { permitted: this.permittedAttempts } : {}),
      unconfirmed: this.uncertain.has(req.taskId),
    };
  }
  readiness(runtime: string): Promise<Outcome | undefined> {
    return Promise.resolve(this.unready.has(runtime) ? { kind: 'setup-blocked' as const, summary: `${runtime} unready`, nextAction: 'fix it' } : undefined);
  }
  admissionPreview(runtime: string, _taskId?: string, _estimate?: UsageEstimate): Promise<{ admitted: boolean; reason?: string; windows?: WindowVerdict[] }> {
    const scripted = this.admission.get(runtime);
    if (scripted) return Promise.resolve({ admitted: false, ...scripted });
    return Promise.resolve(this.refuse.has(runtime) ? { admitted: false, reason: `${runtime} over its threshold` } : { admitted: true });
  }
  recover(): Promise<void> { return Promise.resolve(); }
  inFlight(taskId: string): boolean { return this.running.has(taskId); }
  lostRun(_taskId: string): boolean { return false; }
  wroteComment(commentId: number): boolean { return this.loops.some((l) => l.record.wrote === `comment ${commentId}`); }
  reviewsRun(repo: string, pr: number): ReviewedState[] {
    const seen = new Set<string>();
    return this.ran.filter((i) => i.repo === repo && i.workClass === 'loop-review' && i.loop?.item === `PR #${pr}`).flatMap((i): ReviewedState[] => {
      const state = { head: i.loop!.head!.toLowerCase(), ...(i.loop!.bodyDigest ? { bodyDigest: i.loop!.bodyDigest } : {}) };
      const key = `${state.head}:${state.bodyDigest ?? ''}`;
      if (seen.has(key)) return [];
      seen.add(key);
      return [state];
    });
  }
  retainedReviews(_repo: string, pr: number, at: Required<ReviewedState>): RetainedReview[] {
    return (this.retained.get(pr) ?? []).filter((r) => r.head === at.head && r.bodyDigest === at.bodyDigest
      && !this.loops.some((l) => l.runId === r.runId && l.record.wrote !== undefined));
  }
  attestedDescription(_repo: string, pr: number, head: string): { reviewCommentAtAttestation?: number; round?: number; bodyDigest?: string } | undefined {
    return this.attestedDescriptions.get(`${pr}:${head}`);
  }
  recordLoop(taskId: string, record: Partial<LoopRecord>, runId?: string): void { this.loops.push({ taskId, record, ...(runId ? { runId } : {}) }); }
  recordReview(taskId: string, input: ReviewInput): void { this.reviews.push({ taskId, input }); }
  recordRepair(taskId: string, input: RepairInput): void { this.repairs.push({ taskId, input }); }
  exec(command: string, args: string[]) {
    this.execs.push({ command, args });
    return Promise.resolve(this.execResult(command, args));
  }
}

export function completed(input: DispatchTaskInput): DispatchCommandResult {
  return {
    outcome: { kind: 'completed', taskId: input.taskId, summary: 'fixture run completed', nextAction: 'none' },
    recovered: [],
    runtimeDispatched: true,
    run: {
      id: `run_${input.taskId}`, taskId: input.taskId, attempt: 1, authority: { type: 'grant', id: 'grant_fixture', version: 1 },
      limits: { maxAttempts: 3, maxConcurrentRuns: 1, maxPaidCallUsd: 0 }, runtime: input.runtime, profile: 'default',
      actions: input.actions, settings: {
        requested: { model: input.settings.model ?? 'x', effort: input.settings.effort ?? 'x' },
        resolved: { model: input.settings.model ?? 'x', effort: input.settings.effort ?? 'x' },
        observed: { model: 'unknown', effort: 'unknown' },
      },
      startedAt: 'now', status: 'completed', sessionId: `session-${input.taskId}`,
    },
  };
}

export function refusedByAdmission(input: DispatchTaskInput): DispatchCommandResult {
  return {
    outcome: { kind: 'quota-waiting', taskId: input.taskId, summary: 'does not fit the weekly window', nextAction: 'wait' },
    recovered: [],
    runtimeDispatched: false,
  };
}

/** A completed run whose final reply is `text`, as a claude-local run leaves it in its evidence. */
export function replied(input: DispatchTaskInput, text: string): DispatchCommandResult {
  const evidenceDir = mkdtempSync(join(tmpdir(), 'loop-evidence-'));
  writeFileSync(join(evidenceDir, 'claude-local-stdout.json'), JSON.stringify({ result: text }));
  const result = completed(input);
  return { ...result, run: { ...result.run!, evidenceDir } };
}

/**
 * A run that does what its prompt asks: writes `text` to the output file the prompt names, or, where
 * the prompt names none, gives it as its final reply.
 */
export function writing(text: (input: DispatchTaskInput) => string) {
  return (input: DispatchTaskInput): DispatchCommandResult => {
    const path = outputFileIn(input.prompt);
    if (!path) return replied(input, text(input));
    writeFileSync(path, text(input), 'utf8');
    return completed(input);
  };
}

/** The result token a review prompt gave its run, which a run that follows its prompt copies onto its line. */
export function runToken(prompt: string): string {
  const token = /findings=<N> run=([0-9a-f]{16})/.exec(prompt)?.[1];
  if (!token) throw new Error('the prompt gives no result token');
  return token;
}

/** The output path a stage told the run to write, read back out of its prompt. */
export function outputFileIn(prompt: string): string | undefined {
  return /(\/[^\s`]*\/out\/[^\s`]+\.md)/.exec(prompt)?.[1];
}

/** The operator floor the fixture repository runs under: its integration pull requests target `dev`. */
export const FIXTURE_FLOOR = { prBases: { 'example-org/larkspur': 'dev' }, readOnlyProjects: [] };

/** A body as text the loop's account wrote, for testing a marker reader on its own. */
export function loopBody(body: string): LoopText {
  return loopText({ body, author: LOOP_ACCOUNT }, LOOP_ACCOUNT)!;
}

/** Comments as text the loop's account wrote, for testing a marker reader on its own. */
export function ownTexts<T extends { body: string }>(items: ReadonlyArray<T> | undefined): Array<LoopText<T>> {
  return [...(items ?? [])].map((item) => loopText({ ...item, author: LOOP_ACCOUNT }, LOOP_ACCOUNT)!);
}

/** The last lines of a comment the loop posted: the marker, right above the loop's signature, where alone it counts. */
const signed = <A>(render: (input: A) => string) => (input: A): string => `${render(input)}\n— fixture, ${LOOP_SIGNATURE} in pass p`;
export const signedReviewMarker = signed(renderReviewMarker);
export const signedFixMarker = signed(renderFixMarker);
export const signedAppliedMarker = signed(renderAppliedMarker);
export const signedAcceptedMarker = signed(renderAcceptedMarker);
export const signedReviewAgainMarker = signed(renderReviewAgainMarker);
/** The runs in flight across every fake runtime that shares it, held until a test lets them end. */
export class Gate {
  peak = 0;
  /** Off, a run ends as soon as it starts. */
  hold = true;
  private held = new Map<string, () => void>();
  /** Task ids of the runs in flight, in the order they started. */
  get active(): string[] { return [...this.held.keys()]; }
  async pass(taskId: string): Promise<void> {
    if (!this.hold) return;
    await new Promise<void>((done) => {
      this.held.set(taskId, done);
      this.peak = Math.max(this.peak, this.held.size);
    });
  }
  /** End one held run, or all of them. */
  release(taskId?: string): void {
    for (const id of taskId ? [taskId] : this.active) {
      const done = this.held.get(id);
      this.held.delete(id);
      done?.();
    }
  }
  /** End every run from now on as soon as it starts, and those held. */
  open(): void { this.hold = false; this.release(); }
  /** Resolves once exactly these runs are in flight and nothing further starts; fails when none starts at all. */
  async settled(): Promise<string[]> {
    let before: string | undefined;
    const giveUp = Date.now() + 10_000;
    for (let quiet = 0; quiet < 4;) {
      if (Date.now() > giveUp && this.held.size === 0) throw new Error('no run is in flight');
      await new Promise((r) => setTimeout(r, 10));
      const now = this.active.join();
      quiet = now === before && now !== '' ? quiet + 1 : 0;
      before = now;
    }
    return this.active;
  }
}

/**
 * A runtime the real coordinator dispatches to, for tests that go through
 * `dispatchTask`: it reads a fixed usage, is always ready, and finishes each run with
 * what `answer` returns for its prompt.
 */
export class FakeRuntime implements RuntimeAdapter {
  readonly capabilities: RuntimeCapabilities;
  started: string[] = [];
  constructor(runtime: RuntimeId, public answer: (input: DispatchInput) => string | undefined = () => undefined, readonly gate?: Gate, subscriptionId = `${runtime}-fixture`) {
    this.capabilities = {
      runtime, subscriptionId, supportsModelSelection: true, supportsEffortSelection: true,
      effortLevels: ['low', 'high'], reportsEffectiveSettings: false, acceptsCallerSessionId: false, skillInvocationForm: '/skill:auto <task>',
    };
  }
  readUsage(): Promise<UsageResult> {
    return Promise.resolve({ ok: true, reading: { subscriptionId: this.capabilities.subscriptionId, observedAt: new Date().toISOString(), source: 'fixture',
      windows: [{ kind: 'five-hour', usedPercent: 1, vendorLabel: 'five-hour' }, { kind: 'weekly', usedPercent: 1, vendorLabel: 'weekly' }] } });
  }
  checkReadiness(): Promise<Outcome | undefined> { return Promise.resolve(undefined); }
  async dispatch(input: DispatchInput): Promise<DispatchResult> {
    this.started.push(input.taskId);
    await this.gate?.pass(input.taskId);
    const text = this.answer(input);
    // The coordinator reads a run's text from a file in that attempt's own evidence directory.
    if (text !== undefined) writeFileSync(join(input.evidenceDir, 'output.md'), text, 'utf8');
    const settings = { model: input.settings.model ?? 'vendor-default', effort: input.settings.effort ?? 'vendor-default' };
    return {
      outcome: { kind: 'completed', taskId: input.taskId, runId: input.runId, summary: 'fixture run completed', nextAction: 'none' },
      settings: { requested: settings, resolved: settings, observed: { model: 'unknown', effort: 'unknown' } },
    };
  }
  reconcile(): Promise<Outcome> { return Promise.resolve({ kind: 'remote-uncertain', summary: 'fixture cannot reconcile', nextAction: 'none' }); }
}
