import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type {
  CoordinatorCommands, DispatchTaskInput, EvaluationView, EvidenceView, JobsView, ReadinessView, StatusRun, StatusView, UsageView,
} from '../commands.js';
import type { ConsoleCommands } from '../console/commands.js';
import { createConsoleCommands } from '../console/commands.js';
import { FileStore } from '../console/file-store.js';
import { consoleTarget } from '../console/service.js';
import { fixtureTargetRepo, issue, proposal, snapshot, writeStoreFile } from '../console/testkit.js';
import { GitRepo } from '../loop/git.js';
import { fixtureStoreConfig } from '../loop/testkit.js';
import type { Outcome } from '../core/outcome.js';
import { startUiServer } from './server.js';
import type { ConsoleFeed } from './server.js';

let state = '';
let handle: Awaited<ReturnType<typeof startUiServer>> | undefined;
let calls: unknown[][] = [];

const OPERATOR = 'operator@example.test';
const STATIC = {
  '/': '<!doctype html><html><script src="/app.js"></script></html>',
  '/index.html': '<!doctype html><html><script src="/app.js"></script></html>',
  '/app.js': 'document.body.textContent = "ui";',
  '/styles.css': 'body { color: black; }',
};

beforeEach(() => {
  state = mkdtempSync(join(tmpdir(), 'agentsys-ui-'));
  process.env['AGENTSYS_STATE'] = state;
  calls = [];
});

afterEach(async () => {
  await handle?.close();
  handle = undefined;
  delete process.env['AGENTSYS_STATE'];
  rmSync(state, { recursive: true, force: true });
});

function outcome(kind: Outcome['kind'] = 'completed'): Outcome {
  return { kind, summary: kind, nextAction: 'Inspect the result.' };
}

function fakeCommands(fixtureRun?: StatusRun['run']): CoordinatorCommands {
  const status: StatusView = { generatedAt: new Date().toISOString(), runs: fixtureRun ? [{ run: fixtureRun, elapsedSeconds: 0, active: false }] : [], reservations: [] };
  const jobs: JobsView = { generatedAt: new Date().toISOString(), jobs: [] };
  const usage: UsageView = { generatedAt: new Date().toISOString(), runtimes: [] };
  const readiness: ReadinessView = { generatedAt: new Date().toISOString(), runtimes: [] };
  const evidence: EvidenceView = { generatedAt: new Date().toISOString(), requiredChecks: [], deferred: [], evidenceCount: 0, configuration: { valid: true } };
  const evaluation: EvaluationView = { view: 'summary', scorecards: { report: { key: {}, sampleCount: 0, byStatus: {}, attemptCounts: { recorded: 0, dispatched: 0, dispatchUnknown: 0, delivered: 0, byStatus: {} }, unresolved: 0, failedAttempts: 0, operatorVerdicts: { accepted: 0, 'rework-needed': 0, rejected: 0 }, unrated: 0, caveat: '0 sample(s).' }, count: 0 }, suites: { count: 0 }, trials: { count: 0 } };
  return {
    status: () => status,
    jobs: () => jobs,
    authority: () => ({ generatedAt: new Date().toISOString(), operatorConfigured: true, approvals: [], grants: [] }),
    policy: () => ({ generatedAt: new Date().toISOString(), policy: { subscriptionId: 'test', fiveHourThresholdPercent: 60, weeklyThresholdPercent: 40, safetyMarginPercent: 5, maxReadingAgeSeconds: 300, applicableWindows: ['weekly'], weeklyRampHours: 24 } }),
    ledger: () => ({ generatedAt: new Date().toISOString(), policy: { allowanceUsd: 10 }, remainingUsd: 10, calls: [] }),
    version: () => ({ generatedAt: new Date().toISOString(), active: null, candidates: [], history: [], identity: { loaded: null, onDisk: null, selectedCoordinator: null, loadedMatchesDisk: null, loadedMatchesSelected: null } }),
    usage: async () => usage,
    readiness: async () => readiness,
    evidence: () => evidence,
    evaluation: () => evaluation,
    configuredOperator: () => OPERATOR,
    approve: (actor: { id: string }) => { calls.push(['approve', actor.id]); return {} as never; },
    approvalList: () => [], approvalGet: () => undefined,
    grantCreate: () => ({}) as never, grantList: () => [], grantGet: () => undefined, grantNarrow: () => ({}) as never, grantRevoke: () => ({}) as never,
    policySet: (_actor: unknown, policy: unknown) => { calls.push(['policySet', policy]); return policy as never; }, ledgerAllowanceSet: () => ({}) as never,
    checkDefer: () => ({ checks: [], changed: {} }) as never, checkRestore: () => ({ checks: [], changed: {} }) as never,
    feedbackRecord: () => ({}) as never, versionActivate: () => ({}) as never, versionRollback: () => ({}) as never,
    intakeFailure: () => ({}) as never,
    recover: async () => [],
    dispatch: async (input: DispatchTaskInput) => {
      calls.push(['dispatch', input.taskId]);
      return { outcome: outcome(), recovered: [] };
    },
  } as unknown as CoordinatorCommands;
}

async function start(fixtureRun?: StatusRun['run']): Promise<void> {
  handle = await startUiServer({
    repoRoots: [state],
    commands: fakeCommands(fixtureRun),
    staticFiles: STATIC,
  });
}

async function request(path: string, init: RequestInit = {}): Promise<Response> {
  assert.ok(handle);
  return fetch(`http://127.0.0.1:${handle.port}${path}`, init);
}

async function session(): Promise<{ cookie: string; csrf: string }> {
  assert.ok(handle);
  const bootstrap = await request('/api/session/bootstrap', {
    method: 'POST',
    headers: { 'X-UI-Bootstrap': handle.bootstrapToken },
  });
  assert.equal(bootstrap.status, 200);
  const cookie = bootstrap.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie);
  const payload = await bootstrap.json() as { csrfToken: string };
  return { cookie, csrf: payload.csrfToken };
}

function mutationInit(sessionInfo: { cookie: string; csrf: string }, body: unknown): RequestInit {
  return {
    method: 'POST',
    headers: {
      Cookie: sessionInfo.cookie,
      Origin: `http://127.0.0.1:${handle!.port}`,
      'X-CSRF-Token': sessionInfo.csrf,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  };
}

describe('closing the server', () => {
  it('ends a connection that is still asking, so a page left open does not hold the process', async () => {
    await start();
    const socket = connect(handle!.port, '127.0.0.1');
    await once(socket, 'connect');
    let answered = '';
    socket.on('data', (chunk: Buffer) => { answered += chunk.toString(); });
    const head = `GET /api/session HTTP/1.1\r\nHost: 127.0.0.1:${handle!.port}\r\n`;
    socket.write(`${head}\r\n`);
    await once(socket, 'data');
    answered = '';
    // The page's next request, half sent, is one the close has to wait for.
    socket.write(head);
    await sleep(100);
    // The client never ends the connection itself; the server has to.
    const done = Promise.all([handle!.close(), once(socket, 'end')]);
    handle = undefined;
    socket.write('\r\n');
    const ended = await Promise.race([done.then(() => true), sleep(2_000, false)]);
    socket.destroy();
    assert.match(answered, /^HTTP\/1\.1 401/);
    assert.match(answered, /Connection: close/i);
    assert.equal(ended, true);
  });
});

describe('loopback UI authentication', () => {
  // Holds the decision in docs/adr/20260918-local-console-and-proposing-improve.md.
  it('requires a bootstrap session and one-time token', async () => {
    await start();
    const address = handle!.server.address();
    assert.equal(typeof address === 'object' && address?.address, '127.0.0.1');
    assert.equal((await request('/api/status')).status, 401);
    const page = await request('/');
    assert.match(page.headers.get('content-security-policy') || '', /script-src 'self'/);
    const first = await session();
    assert.equal((await request('/api/session', { headers: { Cookie: first.cookie } })).status, 200);
    assert.equal((await request('/api/session/bootstrap', { method: 'POST', headers: { 'X-UI-Bootstrap': handle!.bootstrapToken } })).status, 401);
    assert.deepEqual(calls, [], 'authentication and reload-shaped GETs do not dispatch work');
  });

  it('rejects cross-origin and missing-CSRF mutations', async () => {
    await start();
    const current = await session();
    const body = { repo: 'owner/repo', scope: 'test', workClass: 'ci-repair', runtime: 'pi-local', profile: 'default', actions: ['review'] };
    const missing = await request('/api/approvals', { method: 'POST', headers: { Cookie: current.cookie, Origin: `http://127.0.0.1:${handle!.port}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(missing.status, 403);
    const crossOrigin = await request('/api/approvals', { method: 'POST', headers: { Cookie: current.cookie, Origin: 'https://evil.example', 'X-CSRF-Token': current.csrf, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(crossOrigin.status, 403);
  });
});

describe('closing the UI server', () => {
  /** Closes it, and hands `afterEach` nothing to wait for should that hang. */
  const closing = (): Promise<string> => {
    const closed = handle!.close().then(() => 'closed');
    handle = undefined;
    return Promise.race([closed, new Promise<string>((resolve) => { setTimeout(resolve, 5_000, 'still open').unref(); })]);
  };

  it('does not wait for a connection a browser opened and never used', async () => {
    await start();
    const spare = connect(handle!.port, '127.0.0.1');
    try {
      await once(spare, 'connect');
      await request('/'); // The server has seen both connections once it answers this one.
      assert.equal(await closing(), 'closed');
    } finally {
      spare.destroy();
    }
  });

  it('lets a request it is working on finish', async () => {
    let answer = (): void => undefined;
    let asked = (): void => undefined;
    const working = new Promise<void>((resolve) => { asked = resolve; });
    const usage = (): Promise<UsageView> => new Promise((resolve) => { answer = () => resolve({ generatedAt: 'later', runtimes: [] }); asked(); });
    handle = await startUiServer({ repoRoots: [state], commands: { ...fakeCommands(), usage }, staticFiles: STATIC });
    const { cookie } = await session();
    const response = request('/api/runtimes/usage', { headers: { Cookie: cookie, Connection: 'close' } });
    await working;
    const closed = closing();
    answer();
    assert.equal((await response).status, 200);
    assert.equal(await closed, 'closed');
  });
});

describe('typed command and CLI mutation boundary', () => {
  it('uses the shared dispatch command and does not accept an actor from the body', async () => {
    await start();
    const current = await session();
    const response = await request('/api/dispatch', mutationInit(current, {
      taskId: 'task_ui', repo: 'owner/repo', workClass: 'ci-repair', runtime: 'pi-local', profile: 'default', actions: ['review'], approvalId: 'apv_abc', prompt: 'read only', repoPath: state,
      settings: {}, estimate: { fiveHourPercent: 1, weeklyPercent: 1, uncertaintyPercent: 1, basis: 'operator-bound', detail: 'test bound' },
    }));
    assert.equal(response.status, 202);
    const operation = await response.json() as { id: string };
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(calls, [['dispatch', 'task_ui']]);
    assert.match(operation.id, /^op_/);
  });

  it('keeps every policy value that is left out or blank, the weekly ramp included', async () => {
    await start();
    const info = await session();
    const current = { subscriptionId: 'test', fiveHourThresholdPercent: 60, weeklyThresholdPercent: 40, safetyMarginPercent: 5, maxReadingAgeSeconds: 300, applicableWindows: ['weekly'], weeklyRampHours: 24 };
    const blank = { fiveHourThresholdPercent: '40', weeklyThresholdPercent: '', safetyMarginPercent: ' ', maxReadingAgeSeconds: '' };
    for (const [body, saved] of [[blank, { ...current, fiveHourThresholdPercent: 40 }], [{ safetyMarginPercent: 0 }, { ...current, safetyMarginPercent: 0 }]] as const) {
      calls.length = 0;
      assert.equal((await request('/api/policies/test', mutationInit(info, body))).status, 200);
      assert.deepEqual(calls, [['policySet', saved]]);
    }
    calls.length = 0;
    for (const body of [{ maxReadingAgeSeconds: 0 }, { maxReadingAgeSeconds: '0' }, { weeklyThresholdPercent: null }, { weeklyThresholdPercent: 'most' }]) {
      assert.equal((await request('/api/policies/test', mutationInit(info, body))).status, 422, JSON.stringify(body));
    }
    assert.deepEqual(calls, []);
  });

  it('derives operator authority for typed mutations', async () => {
    await start();
    const current = await session();
    const response = await request('/api/approvals', mutationInit(current, {
      repo: 'owner/repo', scope: 'test', workClass: 'ci-repair', runtime: 'pi-local', profile: 'default', actions: ['review'],
    }));
    assert.equal(response.status, 200);
    assert.deepEqual(calls[0], ['approve', OPERATOR]);
  });

  it('rejects a browser-supplied actor field', async () => {
    await start();
    const current = await session();
    const response = await request('/api/approvals', mutationInit(current, {
      as: 'attacker@example.test', repo: 'owner/repo', scope: 'test', workClass: 'ci-repair', runtime: 'pi-local', profile: 'default', actions: ['review'],
    }));
    assert.equal(response.status, 400);
    assert.deepEqual(calls, []);
  });
});

describe('bounded evidence access', () => {
  const evidenceRun = (): StatusRun['run'] => ({
    id: 'run_abc123', taskId: 'task', attempt: 1,
    authority: { type: 'approval', id: 'apv_abc', version: 1 },
    limits: { maxAttempts: 1, maxConcurrentRuns: 1, maxPaidCallUsd: 1 },
    runtime: 'pi-local', profile: 'default', actions: ['review'],
    settings: { requested: { model: 'vendor-default', effort: 'vendor-default' }, resolved: { model: 'vendor-default', effort: 'vendor-default' }, observed: { model: 'unknown', effort: 'unknown' } },
    startedAt: new Date().toISOString(), status: 'completed', evidenceDir: join(state, 'evidence', 'run_abc123'),
  });

  it('does not serve paths outside a run evidence directory', async () => {
    mkdirSync(join(state, 'evidence', 'run_abc123'), { recursive: true });
    writeFileSync(join(state, 'outside.txt'), 'secret');
    await start(evidenceRun());
    const current = await session();
    const traversal = await request('/api/evidence/runs/run_abc123/..%2F..%2Foutside.txt', { headers: { Cookie: current.cookie } });
    assert.ok([400, 404].includes(traversal.status));
  });

  it('serves a run\'s kept work as text, and neither lists nor serves a file of another kind or a link', async () => {
    const folder = join(state, 'evidence', 'run_abc123');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'worktree.patch'), 'diff --git a/x b/x\n');
    writeFileSync(join(folder, 'core.bin'), 'x');
    writeFileSync(join(state, 'outside.patch'), 'secret');
    symlinkSync(join(state, 'outside.patch'), join(folder, 'link.patch'));
    await start(evidenceRun());
    const current = await session();
    const get = (name: string) => request(`/api/evidence/runs/run_abc123/${name}`, { headers: { Cookie: current.cookie } });
    const listed = (await (await get('')).json()) as { files: Array<{ name: string }> };
    assert.deepEqual(listed.files.map((f) => f.name), ['worktree.patch']);
    const patch = await get('worktree.patch');
    assert.deepEqual([patch.status, patch.headers.get('content-type'), await patch.text()], [200, 'text/plain; charset=utf-8', 'diff --git a/x b/x\n']);
    assert.equal((await get('core.bin')).status, 400);
    assert.equal((await get('link.patch')).status, 404);
  });
});

describe('the page\'s own files', () => {
  it('serves each file of the build\'s folder by its exact name, with its type, and nothing else', async () => {
    const folder = join(state, 'public');
    mkdirSync(join(folder, 'views'), { recursive: true });
    mkdirSync(join(folder, 'fonts'));
    writeFileSync(join(folder, 'index.html'), '<title>page</title>');
    writeFileSync(join(folder, 'views', 'lines.js'), 'export {};');
    writeFileSync(join(folder, 'fonts', 'face.woff2'), Buffer.from([0, 255, 1]));
    writeFileSync(join(folder, 'fonts', 'OFL.txt'), 'licence');
    writeFileSync(join(folder, 'app.js.map'), '{}');
    writeFileSync(join(state, 'outside.js'), 'secret');
    symlinkSync(join(state, 'outside.js'), join(folder, 'link.js'));
    handle = await startUiServer({ repoRoots: [state], commands: fakeCommands(), staticDir: folder });
    for (const [path, type] of [['/', 'text/html'], ['/views/lines.js', 'text/javascript'], ['/fonts/face.woff2', 'font/woff2'], ['/fonts/OFL.txt', 'text/plain']] as const) {
      const response = await request(path);
      assert.equal(response.status, 200, path);
      assert.match(response.headers.get('content-type')!, new RegExp(type), path);
      assert.match(response.headers.get('content-security-policy')!, /default-src 'self'/, path);
    }
    assert.deepEqual([...new Uint8Array(await (await request('/fonts/face.woff2')).arrayBuffer())], [0, 255, 1]);
    writeFileSync(join(folder, 'later.js'), 'added after the start');
    for (const path of ['/app.js.map', '/link.js', '/later.js', '/..%2Foutside.js', '/views', '/outside.js']) assert.equal((await request(path)).status, 404, path);
  });
});

describe('console routes act only through the console command layer', () => {
  let consoleCalls: Array<[string, string, unknown]> = [];
  let consoleReads: Array<[string, string | undefined]> = [];
  const board = { repo: 'owner/repo', state: { name: 'Nothing to do', because: 'idle' }, items: [], counts: {}, verdicts: [], paused: {} };
  const freshness = { revision: 3, refreshing: true, saved: true, readAt: '2026-09-18T12:00:00Z', ageSeconds: 60 };
  const fakeConsole = (): ConsoleCommands => ({
    start: () => { consoleCalls.push(['start', '', undefined]); },
    facts: async () => ({ freshness, proposals: [] }),
    freshness: () => freshness,
    view: async (options) => { consoleReads.push(['view', options?.refresh]); return { board, policy: { source: 's', stopLines: [], tiers: [], limits: [], ladder: [] } } as never; },
    inspect: async (ref: string, options) => { consoleReads.push([ref, options?.refresh]); return { item: { ref } } as never; },
    steer: async (options) => { consoleReads.push(['steer', options?.refresh]); return { policy: {}, paused: {}, stages: [], runs: [] } as never; },
    act: async (actor, input) => { consoleCalls.push(['act', actor.id, input]); return { ref: input.ref, action: input.action, did: 'done', buildIdentity: { loaded: null, onDisk: null, selectedCoordinator: null, loadedMatchesDisk: null, loadedMatchesSelected: null } }; },
    propose: async (actor, change) => { consoleCalls.push(['propose', actor.id, change]); return { branch: 'b', pr: 1, commit: 'c', opened: true, live: '4', proposed: '5' }; },
    pause: (actor, stage, paused) => { consoleCalls.push(['pause', actor.id, { stage, paused }]); return {}; },
    stopRun: async (actor, runId) => { consoleCalls.push(['stop', actor.id, runId]); return { runId, taskId: 't', stoppedBy: actor.id, at: 'now' }; },
    redispatchRun: async (actor, runId) => { consoleCalls.push(['redispatch', actor.id, runId]); return { outcome: outcome(), recovered: [], runtimeDispatched: true }; },
    freezeCase: async (actor, input) => { consoleCalls.push(['freeze', actor.id, input]); return { version: 'incidents-1', caseId: 'c', oracleDigest: 'd', cases: 1, pins: {} }; },
  });

  async function startConsole(withConsole = true): Promise<void> {
    consoleCalls = [];
    consoleReads = [];
    acted = [];
    handle = await startUiServer({ repoRoots: [state], commands: fakeCommands(), staticFiles: STATIC, feed: feedOf(withConsole ? fakeConsole() : undefined) });
    // The server began the first read before any browser arrived.
    assert.deepEqual(consoleCalls.splice(0).map(([name]) => name), withConsole ? ['start'] : []);
  }

  let acted: string[] = [];
  const picture = { revision: 'r1', at: '2026-09-18T12:00:00.000Z', projects: [], windows: [] };
  const detail = { id: 'run_abc', end: 'running' } as never;
  /** A feed over at most one project, `larkspur`, answered by these commands. */
  const feedOf = (commands: ConsoleCommands | undefined): ConsoleFeed => ({
    size: commands ? 1 : 0,
    project: (id) => (commands && id === 'larkspur' ? { console: commands } : undefined),
    live: (since) => (since === picture.revision ? { revision: picture.revision, at: picture.at, unchanged: true } : picture),
    history: async (hours) => ({ from: String(hours), to: 'now', projects: [], windows: [] }),
    improve: async () => ({ projects: [] }),
    run: async (id, runId) => (id === 'larkspur' && runId === 'run_abc' ? detail : undefined),
    acted: async (id) => { acted.push(id); },
    start: () => commands?.start(),
    close: async () => undefined,
  });

  it('serves the picture and the deeper views to a session only', async () => {
    await startConsole();
    const paths = ['/api/live', '/api/live?since=r1', '/api/history?hours=12', '/api/improve', '/api/projects/larkspur/runs/run_abc'];
    for (const path of paths) assert.equal((await request(path)).status, 401, path);
    const current = await session();
    const get = async (path: string) => {
      const response = await request(path, { headers: { Cookie: current.cookie } });
      return [response.status, await response.json()] as [number, Record<string, unknown>];
    };
    assert.deepEqual(await get('/api/live'), [200, picture]);
    assert.equal((await get('/api/live?since=r1'))[1]['unchanged'], true);
    assert.equal((await get('/api/history?hours=336'))[1]['from'], '336');
    for (const hours of ['', '?hours=4', '?hours=1000000']) assert.equal((await get(`/api/history${hours}`))[0], 422, hours);
    assert.deepEqual(await get('/api/improve'), [200, { projects: [] }]);
    assert.deepEqual(await get('/api/projects/larkspur/runs/run_abc'), [200, detail]);
    assert.equal((await get('/api/projects/larkspur/runs/run_other'))[0], 404);
  });

  it('refuses a project it was not started with, and never falls back to another', async () => {
    await startConsole();
    const current = await session();
    for (const path of ['/api/projects/heron/console/view', '/api/projects/heron/console/steer', '/api/projects/heron/runs/run_abc']) {
      const response = await request(path, { headers: { Cookie: current.cookie } });
      assert.equal(response.status, 404, path);
      assert.match(JSON.stringify(await response.json()), /unknown-project/, path);
    }
    for (const [path, body] of WRITES) {
      assert.equal((await request(path.replace('larkspur', 'heron'), mutationInit(current, body))).status, 404, path);
    }
    // The routes without a project are gone.
    assert.ok([404, 405].includes((await request('/api/console/view', { headers: { Cookie: current.cookie } })).status));
    assert.deepEqual([consoleCalls, consoleReads, acted], [[], [], []]);
  });

  it('has the project\'s store read again after an action, whether or not it was refused', async () => {
    await startConsole();
    const current = await session();
    await request('/api/projects/larkspur/console/stages/shape/pause', mutationInit(current, {}));
    await request('/api/projects/larkspur/console/runs/run_abc/redispatch', mutationInit(current, {}));
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(acted, ['larkspur', 'larkspur']);
  });

  it('joins a re-dispatch asked for again while it is open, and sends nothing twice', async () => {
    let sent = 0;
    let end: () => void = () => undefined;
    const redispatchRun: ConsoleCommands['redispatchRun'] = () => {
      sent++;
      return new Promise((done) => { end = () => done({ outcome: outcome(), recovered: [], runtimeDispatched: true }); });
    };
    handle = await startUiServer({ repoRoots: [state], commands: fakeCommands(), staticFiles: STATIC, feed: feedOf({ ...fakeConsole(), redispatchRun }) });
    const current = await session();
    const ask = async () => ((await (await request('/api/projects/larkspur/console/runs/run_abc/redispatch', mutationInit(current, {}))).json()) as { id: string }).id;
    const first = await ask();
    assert.equal(await ask(), first);
    assert.equal(sent, 1);
    end();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.notEqual(await ask(), first, 'one that has ended can be asked for again');
    assert.equal(sent, 2);
    end();
  });

  it('hands an open re-dispatch only to the project it was asked of', async () => {
    let end = (): void => {};
    const mine: ConsoleCommands['redispatchRun'] = () => new Promise((done) => { end = () => done({ outcome: outcome(), recovered: [], runtimeDispatched: true }); });
    const theirs: ConsoleCommands['redispatchRun'] = async () => { throw new Error('not a run of this project'); };
    handle = await startUiServer({ repoRoots: [state], commands: fakeCommands(), staticFiles: STATIC, feed: { ...feedOf(fakeConsole()), project: (id) => ({ console: { ...fakeConsole(), redispatchRun: id === 'larkspur' ? mine : theirs } }) } });
    const current = await session();
    const ask = async (project: string) => ((await (await request(`/api/projects/${project}/console/runs/run_abc/redispatch`, mutationInit(current, {}))).json()) as { id: string }).id;
    const first = await ask('larkspur');
    assert.notEqual(await ask('heron'), first);
    end();
  });

  it('answers 502 outcome-unknown, not a refusal, where a write was under way', async () => {
    const unknown = async (): Promise<never> => { throw Object.assign(new Error('gh did not answer'), { name: 'OutcomeUnknown' }); };
    handle = await startUiServer({ repoRoots: [state], commands: fakeCommands(), staticFiles: STATIC, feed: feedOf({ ...fakeConsole(), act: unknown, stopRun: unknown }) });
    const current = await session();
    for (const [path, body] of [WRITES[0]!, WRITES[4]!]) {
      const response = await request(path, mutationInit(current, body));
      assert.equal(response.status, 502, path);
      assert.deepEqual(await response.json(), { ok: false, error: { code: 'outcome-unknown', message: 'gh did not answer' } });
    }
  });

  it('passes the browser only the choice of how fresh an answer must be', async () => {
    await startConsole();
    const current = await session();
    const get = (path: string) => request(path, { headers: { Cookie: current.cookie } });
    for (const path of ['/api/projects/larkspur/console/view', '/api/projects/larkspur/console/view?refresh=wait', '/api/projects/larkspur/console/steer?refresh=none', '/api/projects/larkspur/console/inspect?ref=%2312&refresh=none']) assert.equal((await get(path)).status, 200, path);
    assert.deepEqual(consoleReads, [['view', undefined], ['view', 'wait'], ['steer', 'none'], ['#12', 'none']]);
    assert.equal((await get('/api/projects/larkspur/console/view?refresh=never')).status, 422);
  });

  const WRITES: Array<[string, unknown]> = [
    ['/api/projects/larkspur/console/actions', { ref: '#12', action: 'apply-shaped', expected: 'a'.repeat(64) }],
    ['/api/projects/larkspur/console/policy', { kind: 'stop-line', label: 'type:chore', value: 5 }],
    ['/api/projects/larkspur/console/stages/shape/pause', {}],
    ['/api/projects/larkspur/console/stages/shape/resume', {}],
    ['/api/projects/larkspur/console/runs/run_abc123/stop', {}],
    ['/api/projects/larkspur/console/runs/run_abc123/redispatch', {}],
    ['/api/projects/larkspur/console/cases', { ref: 'PR #12', kind: 'reviewer-detects-bad-candidate', expected: 'defect-reported', words: 'the review names the retry', defectPattern: 'sync.ts' }],
    ['/api/projects/larkspur/console/stages/improve/pause', {}],
  ];

  it('refuses every console route without a session, and every console write without the CSRF token', async () => {
    await startConsole();
    for (const path of ['/api/projects/larkspur/console/view', '/api/projects/larkspur/console/steer', '/api/projects/larkspur/console/inspect?ref=%2312']) {
      assert.equal((await request(path)).status, 401, path);
    }
    const current = await session();
    for (const [path, body] of WRITES) {
      assert.equal((await request(path, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${handle!.port}` }, body: JSON.stringify(body) })).status, 401, `${path} without a session`);
      const noCsrf = await request(path, { method: 'POST', headers: { Cookie: current.cookie, Origin: `http://127.0.0.1:${handle!.port}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      assert.equal(noCsrf.status, 403, `${path} without CSRF`);
    }
    assert.deepEqual(consoleCalls, []);
  });

  it('refuses a browser-supplied actor, operator, or repository path on every console write', async () => {
    await startConsole();
    const current = await session();
    for (const [path, body] of WRITES) {
      for (const extra of [{ as: 'x' }, { operator: 'attacker' }, { actor: 'x' }, { repoPath: '/etc' }, { repo: 'other/repo' }]) {
        const response = await request(path, mutationInit(current, { ...(body as object), ...extra }));
        assert.equal(response.status, 400, `${path} with ${Object.keys(extra)[0]}`);
      }
    }
    assert.deepEqual(consoleCalls, []);
  });

  it('passes the configured operator, never anything from the browser, to each console command', async () => {
    await startConsole();
    const current = await session();
    for (const [path, body] of WRITES) {
      const response = await request(path, mutationInit(current, body));
      assert.ok([200, 202].includes(response.status), `${path} answered ${response.status}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(consoleCalls.map(([name, actor]) => [name, actor]), [
      ['act', OPERATOR], ['propose', OPERATOR], ['pause', OPERATOR], ['pause', OPERATOR], ['stop', OPERATOR], ['redispatch', OPERATOR], ['freeze', OPERATOR], ['pause', OPERATOR],
    ]);
    assert.deepEqual(consoleCalls[2]![2], { stage: 'shape', paused: true });
    assert.deepEqual(consoleCalls[3]![2], { stage: 'shape', paused: false });
    assert.deepEqual(consoleCalls.at(-1)![2], { stage: 'improve', paused: true });
  });

  it('validates what the browser names: items, actions, stages, runs and table cells', async () => {
    await startConsole();
    const current = await session();
    const bad: Array<[string, unknown, number]> = [
      ['/api/projects/larkspur/console/actions', { ref: '../12', action: 'apply-shaped' }, 422],
      ['/api/projects/larkspur/console/actions', { ref: '#12', action: 'merge-main' }, 422],
      ['/api/projects/larkspur/console/actions', { ref: '#12', action: 'apply-shaped' }, 422],
      ['/api/projects/larkspur/console/actions', { ref: '#12', action: 'apply-shaped', expected: 'wrong' }, 422],
      ['/api/projects/larkspur/console/policy', { kind: 'stop-line', label: 'type:chore | 9', value: 5 }, 422],
      ['/api/projects/larkspur/console/policy', { kind: 'tier', stage: 'shape', runtime: 'nope', model: 'm', effort: 'e', fiveHourPercent: 1, weeklyPercent: 1 }, 422],
      ['/api/projects/larkspur/console/stages/deploy/pause', {}, 422],
      ['/api/projects/larkspur/console/runs/..%2Fx/stop', {}, 404],
      ['/api/projects/larkspur/console/cases', { ref: 'PR #12', kind: 'made-up', expected: 'x', words: 'y' }, 422],
    ];
    for (const [path, body, status] of bad) assert.equal((await request(path, mutationInit(current, body))).status, status, path);
    assert.equal((await request('/api/projects/larkspur/console/inspect?ref=..%2Fetc', { headers: { Cookie: current.cookie } })).status, 422);
    assert.deepEqual(consoleCalls, []);
  });

  it('says how to start the console when no store was named at startup', async () => {
    await startConsole(false);
    const current = await session();
    const view = await request('/api/projects/larkspur/console/view', { headers: { Cookie: current.cookie } });
    assert.equal(view.status, 404);
    assert.match(JSON.stringify(await view.json()), /agentsys ui --repo <path>/);
    assert.equal((await request('/api/projects/larkspur/console/actions', mutationInit(current, { ref: '#1', action: 'apply-shaped', expected: 'a'.repeat(64) }))).status, 404);
  });

  it('binds a real action to the inspected fingerprint and refuses a changed ticket through HTTP', async () => {
    const fixture = fixtureTargetRepo(state, fixtureStoreConfig());
    writeFileSync(join(state, 'config.json'), JSON.stringify({ operator: OPERATOR }));
    const storePath = join(state, 'store.json');
    writeStoreFile(storePath, snapshot({ issues: [issue(12, { body: 'initial body', comments: [proposal('initial body')] })] }));
    const store = new FileStore(storePath);
    const repo = new GitRepo(fixture.path);
    handle = await startUiServer({ repoRoots: [state], commands: fakeCommands(), staticFiles: STATIC,
      feed: feedOf(createConsoleCommands({ target: await consoleTarget(repo, store), store, git: repo, coordinator: fakeCommands(),
        mergeStage: async () => ({ produced: false, summary: 'not ready' }) })) });
    const current = await session();
    const inspect = async () => (await (await request('/api/projects/larkspur/console/inspect?ref=%2312&refresh=wait', { headers: { Cookie: current.cookie } })).json()) as { actionToken: string; evidence: Array<{ text: string; current: boolean }> };
    const first = await inspect();
    assert.match(first.evidence[0]!.text, /the draft/);
    assert.equal(first.evidence[0]!.current, true);
    const file = JSON.parse(readFileSync(storePath, 'utf8')) as { issues: Array<{ body: string }>; writes: unknown[]; failRead?: string };
    file.issues[0]!.body = 'changed';
    writeFileSync(storePath, JSON.stringify(file));
    const stale = await request('/api/projects/larkspur/console/actions', mutationInit(current, { ref: '#12', action: 'apply-shaped', expected: first.actionToken }));
    assert.equal(stale.status, 409);
    assert.match(JSON.stringify(await stale.json()), /Refresh/);
    assert.deepEqual(JSON.parse(readFileSync(storePath, 'utf8') as string).writes, []);
    file.issues[0]!.body = 'initial body';
    file.failRead = 'store offline';
    writeFileSync(storePath, JSON.stringify(file));
    assert.equal((await request('/api/projects/larkspur/console/actions', mutationInit(current, { ref: '#12', action: 'apply-shaped', expected: first.actionToken }))).status, 409);
    delete file.failRead;
    writeFileSync(storePath, JSON.stringify(file));
    const fresh = await inspect();
    const result = await request('/api/projects/larkspur/console/actions', mutationInit(current, { ref: '#12', action: 'apply-shaped', expected: fresh.actionToken }));
    assert.equal(result.status, 200);
    assert.match(JSON.stringify(await result.json()), /labeled #12 shaped/);
    assert.equal(JSON.parse(readFileSync(storePath, 'utf8') as string).writes.length, 1);
  });

  it('never echoes a credential from the environment in a response', async () => {
    // Built at run time so the test source holds no credential-shaped literal.
    const secrets = { TELEGRAM_BOT_TOKEN: `${'7'.repeat(9)}:${'T'.repeat(35)}`, GITHUB_TOKEN: `${'gh'}p_${'G'.repeat(36)}`, GH_TOKEN: `${'gh'}o_${'H'.repeat(36)}` };
    const saved = Object.fromEntries(Object.keys(secrets).map((k) => [k, process.env[k]]));
    Object.assign(process.env, secrets);
    try {
      await startConsole();
      const current = await session();
      const bodies: string[] = [];
      for (const path of ['/api/session', '/api/projects/larkspur/console/view', '/api/projects/larkspur/console/steer', '/api/projects/larkspur/console/inspect?ref=%2312', '/api/overview', '/api/status']) {
        bodies.push(await (await request(path, { headers: { Cookie: current.cookie } })).text());
      }
      for (const [path, body] of WRITES) bodies.push(await (await request(path, mutationInit(current, body))).text());
      for (const value of Object.values(secrets)) {
        assert.ok(bodies.every((b) => !b.includes(value)), 'no response carries a credential');
      }
    } finally {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  });
});
