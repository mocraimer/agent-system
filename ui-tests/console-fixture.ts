import { execFileSync, spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { fixtureStoreConfig, SHA } from '../dist/loop/testkit.js';
import {
  card, claim, comment, FIXTURE_SLUG, fixtureTargetRepo, issue, proposal, pull, review, writeStoreFile,
} from '../dist/console/testkit.js';
import { renderFaultMarker } from '../dist/loop/markers.js';
import { Feed } from '../dist/console/feed.js';
import type { FeedOptions } from '../src/console/feed.js';
import type { ConsoleCommands } from '../src/console/commands.js';
import type { ProjectConsole } from '../src/console/projects.js';
import type { StoreSnapshot } from '../src/console/snapshot.js';
import type { PassReport } from '../src/loop/supervisor.js';
import type { Scorecard } from '../src/eval/scorecard.js';
import type { DispatchInput, DispatchResult, RuntimeAdapter, RuntimeCapabilities } from '../src/adapters/types.js';
import type { Outcome } from '../src/core/outcome.js';
import type { UsageResult } from '../src/core/usage.js';

/**
 * Fixture state for the console: a target repository on disk, a store file in
 * place of GitHub, the loop's last pass and scorecards in a coordinator state
 * directory. Titles and counts are sized like a real store's, not placeholders.
 */

export const OPERATOR = 'octocat';

/** One project answered by commands in this process, so a test can inject its adapters or its store. */
export const feedOver = (repoPath: string, commands: ConsoleCommands, options: Partial<FeedOptions> = {}): Feed => new Feed({
  projects: [{
    id: 'larkspur', name: 'larkspur', repo: FIXTURE_SLUG, repoPath, console: commands as unknown as ProjectConsole,
    failure: () => undefined, close: async () => undefined,
  }],
  armed: async () => [],
  ...options,
});
export const STORE_CONFIG = fixtureStoreConfig({
  typeRows: ['| `type:bug` | 4 |', '| `type:chore` | 5 |'], defaultRung: 4,
  // Shape lists both families, as a real policy often does; the other stages keep one row.
  stageRows: [
    '| shape | claude-local | model-shape | low | 1 | 1 |',
    '| shape | pi-local | model-gpt | high | 0 | 1 |',
    '| assess | claude-local | model-assess | low | 1 | 1 |',
    '| sweep | claude-local | model-sweep | low | 1 | 1 |',
    '| fix | claude-local | model-fix | low | 1 | 1 |',
    '| check | claude-local | model-check | low | 1 | 1 |',
  ],
});

const LONG_TITLES = [
  'Sync: when two devices edit the same collection offline, merge both sets of changes instead of keeping only the last one to reconnect',
  'Importer: read bookmark files that nest folders more than eight levels deep',
  'Reader view: honour the system font size on Android tablets',
  'Search: rank an exact title match above a body match',
  'Tags: let a reader rename a tag without retagging every article by hand',
  'Offline: show which saved articles are available without a connection',
  'docs: explain how the extension decides what counts as the article body',
  'Shortcuts: j and k move between articles in the list, and o opens one',
  'Export: write highlights to Markdown with the article link above each group',
  'Dark theme: code blocks in saved articles lose their contrast',
  'Feeds: subscribe to a site from its article page in one click',
  'Archive: keep an article’s reading position when it is archived and restored',
  'Sharing: a read-only link to one collection, revocable by its owner',
  'First run: import the browser’s own reading list',
  'Content: a “Why is this page blank in reader view?” help page',
  'test: cover the list virtualisation with 10,000 articles',
  'Bug: a renamed collection keeps its old name in the sidebar until reload',
  'Digest: let a reader pick the weekday the weekly digest arrives',
  'Larkspur as an assistant connector: an MCP server for saving, searching and tagging articles',
  'Tech debt: move the mobile app off the deprecated navigation library before the next major upgrade',
];

export function populatedStore(): StoreSnapshot {
  const issues = LONG_TITLES.map((title, i) => {
    const body = `Body of ticket ${300 + i}.`;
    return issue(300 + i, { title, body, labels: i % 3 === 0 ? ['type:bug'] : ['type:chore'], comments: [proposal(body)] });
  });
  issues.push(
    issue(623, { title: 'Write down which branch each surface ships from', labels: ['shaped', 'effort:backlog', 'type:docs'], events: [{ type: 'labeled', label: 'shaped', actor: OPERATOR, at: '2026-09-08T04:18:35Z' }] }),
    issue(636, { title: 'api pins an older markdown parser than the web app', labels: ['auto', 'shaped', 'effort:backlog'], comments: [claim()] }),
    issue(640, { title: 'Launch: the reading list, collections and the extension', labels: ['effort', 'effort:backlog'] }),
    issue(652, { title: 'Escalated: run-ticket could not reproduce the failing sync test', labels: ['escalated', 'shaped', 'auto', 'effort:backlog'], events: [{ type: 'labeled', label: 'auto', actor: OPERATOR, at: '2026-09-16T09:12:00Z' }, { type: 'labeled', label: 'escalated', actor: OPERATOR, at: '2026-09-17T09:12:00Z' }] }),
    issue(660, { title: 'Hand-held migration of the sync queue', labels: ['shaped'], assignees: ['someone-else'] }),
    issue(690, { author: 'octocat', title: '[loop] sweep stalled: sweep stage', body: `${renderFaultMarker('ab'.repeat(16))}\nThe sweep stage waited two passes.` }),
    issue(671, { title: 'Collections: drag an article between two collections' }),
  );
  const head = SHA('head-701');
  const clean = SHA('head-702');
  return {
    repo: FIXTURE_SLUG,
    takenAt: new Date().toISOString(),
    issues,
    pulls: [
      pull(679, { title: 'fix(sync): keep the newer edit when two devices save at once (#611)', headRefName: 'ticket/611', headRefOid: head, comments: [review(head, 3)] }),
      pull(686, { title: 'fix(import): skip duplicate bookmarks when a file is imported twice (#621)', headRefName: 'ticket/621' }),
      pull(691, { title: 'fix(limits): count a saved article once when it is saved twice (#610)', headRefName: 'ticket/610', checks: 'failure' }),
      pull(702, { title: 'chore(deps): drop the unused lodash.merge pin', headRefName: 'ticket/302', headRefOid: clean, comments: [review(clean, 0)] }),
      pull(703, { title: 'fix(extension): keep the popup open when a page has no text', headRefName: 'ticket/300', headRefOid: clean, comments: [review(clean, 0)] }),
    ],
    referencedIssues: [],
    referencedPulls: [],
  };
}

export function emptyStore(): StoreSnapshot {
  return { repo: FIXTURE_SLUG, takenAt: new Date().toISOString(), issues: [], pulls: [], referencedIssues: [], referencedPulls: [] };
}

export function lastPass(classification: PassReport['classification'], because: string): PassReport {
  const now = new Date(Date.now() - 4 * 60_000).toISOString();
  return { passId: 'pass_fixture0001', repo: FIXTURE_SLUG, dryRun: false, startedAt: now, endedAt: now, classification, because, stages: [], faults: [] };
}

export interface ConsoleFixture {
  root: string;
  state: string;
  repo: string;
  storeFile: string;
  /** Further projects the console is started with, each with its own checkout and store. */
  others?: Array<{ repo: string; storeFile: string }>;
}

/** A second project beside the fixture's, armed, with no loop process up. */
export function addProject(f: ConsoleFixture, name: string): { slug: string; loop: string; storeFile: string } {
  const slug = `example-org/${name}`;
  mkdirSync(join(f.root, name), { recursive: true });
  const { path: repo } = fixtureTargetRepo(join(f.root, name), STORE_CONFIG, slug);
  const storeFile = join(f.root, `${name}.json`);
  writeStoreFile(storeFile, populatedStore(), OPERATOR);
  execFileSync(process.execPath, ['dist/cli/main.js', 'floor', '--repo', slug, '--pr-base', 'dev', '--as', OPERATOR], { env: { ...process.env, AGENTSYS_STATE: f.state } });
  const loop = join(f.state, 'loop', slug.replace(/[^A-Za-z0-9._-]+/g, '_'));
  mkdirSync(loop, { recursive: true });
  writeFileSync(join(loop, 'armed.json'), JSON.stringify({ slug, repoPath: repo, intervalSeconds: 600 }));
  (f.others ??= []).push({ repo, storeFile });
  return { slug, loop, storeFile };
}

/** Lay out a fixture under `root`: target repo, store file, coordinator state with an operator. */
export function consoleFixture(root: string, store: StoreSnapshot, pass: PassReport | undefined, cards: Scorecard[] = [], config = STORE_CONFIG): ConsoleFixture {
  const { path: repo } = fixtureTargetRepo(root, config);
  const state = join(root, 'state');
  const storeFile = join(root, 'store.json');
  writeStoreFile(storeFile, store, OPERATOR);
  execFileSync(process.execPath, ['dist/cli/main.js', 'init', '--operator', OPERATOR], { env: { ...process.env, AGENTSYS_STATE: state } });
  execFileSync(process.execPath, ['dist/cli/main.js', 'floor', '--repo', FIXTURE_SLUG, '--pr-base', 'dev', '--as', OPERATOR], { env: { ...process.env, AGENTSYS_STATE: state } });
  if (pass) {
    const dir = join(state, 'loop', FIXTURE_SLUG.replace(/[^A-Za-z0-9._-]+/g, '_'));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'state.json'), JSON.stringify({ repo: FIXTURE_SLUG, passes: 17, streaks: {}, faults: {}, lastPass: pass }));
  }
  mkdirSync(join(state, 'scorecards'), { recursive: true });
  for (const c of cards) writeFileSync(join(state, 'scorecards', `${c.id}.json`), JSON.stringify(c));
  return { root, state, repo, storeFile };
}

export function fixtureCards(): Scorecard[] {
  return [
    card('card_loop-shape-318-aa', { stage: 'shape', item: '#318', workType: 'chore', wrote: 'comment 1' }, {
      settings: { requested: { model: 'claude-opus-5-5', effort: 'medium' }, resolved: { model: 'claude-opus-5-5', effort: 'medium' }, observed: { model: 'claude-opus-5-5', effort: 'medium' }, prompt: { template: 'shape', digest: 'c0ffee'.repeat(10) + 'abcd' } },
    }),
    card('card_loop-review-pr679-aa', { stage: 'review', item: 'PR #679', workType: 'bug', head: SHA('head-701'), findings: 3, independent: true }),
  ];
}

/** Start `agentsys ui` — the real entry point — against a fixture, and return its bootstrap URL. */
export async function startConsole(f: ConsoleFixture, extraEnv: Record<string, string> = {}): Promise<{ url: string; child: ChildProcessWithoutNullStreams }> {
  const projects = [{ repo: f.repo, storeFile: f.storeFile }, ...(f.others ?? [])];
  const named = projects.flatMap((p) => ['--repo', p.repo, '--store-file', p.storeFile]);
  const child = spawn(process.execPath, ['dist/cli/main.js', 'ui', ...named], {
    cwd: process.cwd(), env: { ...process.env, AGENTSYS_STATE: f.state, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const url = await new Promise<string>((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => reject(new Error(`UI server did not print a URL. Output: ${output}`)), 20_000);
    const onData = (chunk: Buffer): void => {
      output += chunk.toString('utf8');
      const match = /Agent system UI listening at (http:\/\/127\.0\.0\.1:\d+\/#bootstrap=[^\s]+)/.exec(output);
      if (match) { clearTimeout(timer); resolve(match[1]!); }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', (c: Buffer) => { output += c.toString('utf8'); });
    child.once('exit', (code) => { if (code !== 0) reject(new Error(`UI server exited ${code}: ${output}`)); });
  });
  return { url, child };
}

/** Stop a console and wait for it to exit before its folder goes: it writes there until then. */
export async function stopConsole(child: ChildProcess, root: string): Promise<void> {
  if (child.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    await exited;
  }
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

/**
 * A claude-local stand-in. `check-pr` runs answer PASS, or FAIL for the heads in
 * `failing`; any other run completes at once, or — with `block` — waits until it
 * is stopped, the way a long model run would.
 */
export class JourneyAdapter implements RuntimeAdapter {
  readonly capabilities: RuntimeCapabilities = {
    runtime: 'claude-local', subscriptionId: 'journey-subscription', supportsModelSelection: true, supportsEffortSelection: true,
    effortLevels: ['low', 'medium', 'high'], reportsEffectiveSettings: true, acceptsCallerSessionId: true, skillInvocationForm: '/fake <task>',
  };
  block = false;
  failing = new Set<string>();
  dispatched: DispatchInput[] = [];
  private waiting = new Map<string, () => void>();
  private sessions = 0;

  readUsage(): Promise<UsageResult> {
    return Promise.resolve({ ok: true, reading: { subscriptionId: 'journey-subscription', observedAt: new Date().toISOString(), source: 'journey fake', windows: [
      { kind: 'five-hour', usedPercent: 1, vendorLabel: 'five-hour' }, { kind: 'weekly', usedPercent: 1, vendorLabel: 'weekly' },
    ] } });
  }
  checkReadiness(): Promise<Outcome | undefined> { return Promise.resolve(undefined); }
  newSessionId(): string { return `journey-session-${++this.sessions}`; }
  async dispatch(input: DispatchInput): Promise<DispatchResult> {
    this.dispatched.push(input);
    mkdirSync(input.evidenceDir, { recursive: true });
    const settings = { requested: { model: input.settings.model ?? 'x', effort: input.settings.effort ?? 'x' }, resolved: { model: input.settings.model ?? 'x', effort: input.settings.effort ?? 'x' }, observed: { model: input.settings.model ?? 'x', effort: input.settings.effort ?? 'x' } };
    const check = /check-pr skill for .*\/pull\/(\d+)/.exec(input.task);
    if (check) {
      const head = /The head you are checking is ([0-9a-f]+)/.exec(input.task)?.[1] ?? '';
      const verdict = this.failing.has(head) ? '## check-pr: FAIL\n- a required check is red' : '## check-pr: PASS';
      writeFileSync(join(input.evidenceDir, 'claude-local-stdout.json'), JSON.stringify({ result: verdict }));
      return { outcome: { kind: 'completed', taskId: input.taskId, runId: input.runId, summary: 'checked', nextAction: 'none' }, settings };
    }
    if (this.block) {
      await new Promise<void>((resolve) => this.waiting.set(input.sessionId ?? input.runId, resolve));
      return { outcome: { kind: 'checks-failed', taskId: input.taskId, runId: input.runId, summary: 'stopped before it finished', nextAction: 'redispatch it' }, settings };
    }
    return { outcome: { kind: 'completed', taskId: input.taskId, runId: input.runId, summary: 'done', nextAction: 'none' }, settings };
  }
  reconcile(): Promise<Outcome> { return Promise.resolve({ kind: 'checks-failed', summary: 'not running', nextAction: 'none' }); }
  stop(sessionId: string): Promise<boolean> {
    const done = this.waiting.get(sessionId);
    if (!done) return Promise.resolve(false);
    this.waiting.delete(sessionId);
    done();
    return Promise.resolve(true);
  }
}

export function journeyStore() {
  const store = populatedStore();
  const failingHead = SHA('head-704');
  store.issues.push(issue(404, { title: 'Clean ticket whose check-pr fails', labels: ['type:chore'] }));
  store.issues.push(issue(637, { title: 'Web: upgrade the date library to the current minor release', labels: ['auto', 'shaped', 'effort:backlog'], comments: [claim()] }));
  store.referencedPulls.push(pull(661, { headRefName: 'ticket/637', state: 'MERGED', mergedAt: '2026-09-13T19:59:00Z', mergedBy: OPERATOR }));
  store.pulls.push(pull(704, { title: 'chore: a clean PR whose check-pr fails', headRefName: 'ticket/404', headRefOid: failingHead, comments: [review(failingHead, 0)] }));
  return { store, failingHead };
}

export { comment };

/** A run record written as the coordinator leaves it, for a state no dispatch in a test can reach. */
/** Forty long runs within one hour: each wide enough to draw, together far more than five rows hold. The first `delivered` are confirmed. */
export function crowdedRuns(f: ConsoleFixture, delivered = 0): void {
  const start = Date.now() - 3 * 3_600_000;
  for (let i = 0; i < 40; i++) {
    const at = start + i * 60_000;
    const ended = new Date(at + 3_600_000).toISOString();
    runRecord(f, `run_crowd_${i}`, { stage: 'sweep', item: '#636' }, at, 'model-sweep', { status: 'completed', endedAt: ended, timing: { dispatchStartedAt: new Date(at).toISOString(), providerEndedAt: ended },
      ...(i < delivered ? { delivery: { status: 'delivered', source: 'runtime', verifiedAt: ended } } : {}) });
  }
}

export function runRecord(f: ConsoleFixture, id: string, loop: { stage: string; item: string } | undefined, startedAt: number, model: string, more: object): void {
  mkdirSync(join(f.state, 'runs'), { recursive: true });
  const settings = { model, effort: 'low' };
  writeFileSync(join(f.state, 'runs', `${id}.json`), JSON.stringify({
    id, taskId: id, attempt: 1, repo: FIXTURE_SLUG, runtime: 'claude-local', startedAt: new Date(startedAt).toISOString(),
    workClass: loop ? `loop-${loop.stage}` : 'ci-repair', runtimeDispatched: true, authority: { type: 'grant', id: 'grant_fixture', version: 1 },
    limits: { maxAttempts: 2, maxConcurrentRuns: 1, maxPaidCallUsd: 0 }, profile: 'default', actions: ['review'],
    settings: { requested: settings, resolved: settings, observed: settings }, ...(loop ? { loop: { ...loop, workType: 'chore' } } : {}), ...more,
  }));
}

/**
 * What months of running leave behind: fourteen runs nobody knows the end of, six
 * of them at sweep and eight that no stage claims, two lost reviews, and one sweep
 * that is going on.
 */
export function oldRuns(f: ConsoleFixture): void {
  const day = 86_400_000;
  for (let i = 0; i < 14; i++) {
    const at = Date.now() - (40 + i * 6) * day;
    runRecord(f, `run_unknown_${i}`, i < 6 ? { stage: 'sweep', item: `#${240 + i}` } : undefined, at, 'model-sweep', { status: 'remote-uncertain' });
  }
  for (let i = 0; i < 2; i++) {
    runRecord(f, `run_lost_${i}`, { stage: 'review', item: `PR #${40 + i}` }, Date.now() - (3 + i) * day, 'model-sweep', { status: 'running', dispatchOwner: { host: hostname(), pid: 4_194_303 } });
  }
  runRecord(f, 'run_going', { stage: 'sweep', item: '#200' }, Date.now() - 600_000, 'model-sweep', { status: 'running', dispatchOwner: { host: hostname(), pid: process.pid } });
}

/** Twelve sweeps that ended within seconds on one setting, and a setting run once. */
export function quickRuns(f: ConsoleFixture): void {
  mkdirSync(join(f.state, 'scorecards'), { recursive: true });
  const at = Date.now() - 3_600_000;
  const one = (id: string, model: string, ms: number): void => {
    const ended = new Date(at + ms).toISOString();
    runRecord(f, id, { stage: 'sweep', item: '#636' }, at, model, { status: 'completed', endedAt: ended, timing: { dispatchStartedAt: new Date(at).toISOString(), providerEndedAt: ended } });
    const settings = { model, effort: 'low' };
    writeFileSync(join(f.state, 'scorecards', `card_${id}.json`), JSON.stringify(card(`card_${id}`, { stage: 'sweep', item: '#636', workType: 'chore' }, {
      repo: FIXTURE_SLUG, runIds: [id], createdAt: new Date(at).toISOString(), settings: { requested: settings, resolved: settings, observed: settings },
    })));
  };
  for (let i = 0; i < 12; i++) one(`run_quick_${i}`, 'model-quick', 2000);
  one('run_rare', 'model-rare', 600_000);
}

/** A loop that was off for an hour and a half of the last three: a pass every ten minutes on both sides. */
export function passesWithAGap(f: ConsoleFixture): void {
  const dir = join(f.state, 'loop', FIXTURE_SLUG.replace(/[^A-Za-z0-9._-]+/g, '_'));
  mkdirSync(dir, { recursive: true });
  const lines = [170, 160, 150, 60, 50, 40, 30, 20, 10].flatMap((ago, i) => [
    `pass pass_${i} on ${FIXTURE_SLUG} started ${new Date(Date.now() - ago * 60_000).toISOString()}`,
    `pass pass_${i}: idle-empty — no runnable work`,
  ]);
  writeFileSync(join(dir, 'passes.log'), `${lines.join('\n')}\n`);
}

/** Passes with a gap, a finished sweep, and runs going on at shape and at sweep. */
export function gapAndRuns(f: ConsoleFixture): void {
  passesWithAGap(f);
  const at = Date.now() - 300_000;
  const ended = new Date(at + 120_000).toISOString();
  runRecord(f, 'run_done', { stage: 'sweep', item: '#636' }, at, 'model-sweep', { status: 'completed', endedAt: ended, timing: { dispatchStartedAt: new Date(at).toISOString(), providerEndedAt: ended } });
  for (const [id, stage] of [['run_early', 'shape'], ['run_going', 'sweep']] as const) {
    runRecord(f, id, { stage, item: '#636' }, at, 'model-sweep', { status: 'running', dispatchOwner: { host: hostname(), pid: process.pid } });
  }
}

/** Runs going on side by side: three reviews, two sweeps and a fix. */
export function parallelRuns(f: ConsoleFixture): void {
  const runs = [['run_reviewa', 'review', 'PR #679'], ['run_reviewb', 'review', 'PR #686'], ['run_reviewc', 'review', 'PR #702'],
    ['run_sweepa', 'sweep', '#636'], ['run_sweepb', 'sweep', '#623'], ['run_fixa', 'fix', 'PR #691']] as const;
  runs.forEach(([id, stage, item], i) => runRecord(f, id, { stage, item }, Date.now() - (i + 2) * 60_000, 'model-sweep', { status: 'running', dispatchOwner: { host: hostname(), pid: process.pid } }));
}
