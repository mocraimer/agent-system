import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { PiAdapter } from '../adapters/pi.js';
import { AT_ONCE, EVERY_PASS, GhStore, LOOP_WRITE_RETRIES_MS, NotWritten } from './github.js';
import { AUTO_LABEL, NEEDS_HUMAN_LABEL, onPull, onTicket, STATUS_READY, STATUS_WORKING } from './labels.js';
import { loopComment } from './markers.js';

/** Exercise the production gh subprocess boundary without a network or login. */
describe('complete workflow history for an exact branch and commit', () => {
  let dir: string;
  let originalPath: string | undefined;
  const sha = 'a'.repeat(40);
  const run = (id: number, name = 'Claude Code', conclusion: string | null = 'skipped') => ({
    id, status: conclusion === null ? 'in_progress' : 'completed', conclusion, head_sha: sha, name,
    run_attempt: 1, run_started_at: new Date(Date.UTC(2026, 8, 22, 0, 0, id)).toISOString(),
  });
  const respond = (workflow_runs: ReturnType<typeof run>[], total_count = workflow_runs.length, error = '') => {
    writeFileSync(join(dir, 'response.json'), JSON.stringify({ workflow_runs, total_count, error }));
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'agentsys-gh-history-'));
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'bin', 'gh'), `#!${process.execPath}
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
const data = JSON.parse(fs.readFileSync(${JSON.stringify(join(dir, 'response.json'))}, 'utf8'));
fs.appendFileSync(${JSON.stringify(join(dir, 'arguments.jsonl'))}, JSON.stringify(args) + '\\n');
if (data.error) { console.error(data.error); process.exit(1); }
if (args[0] !== 'api' || !args.includes('--paginate') || !args.includes('--jq')) {
  console.error('unexpected gh command'); process.exit(2);
}
const jq = args[args.indexOf('--jq') + 1];
if (!jq) { console.error('missing jq expression'); process.exit(2); }
const pages = Math.max(1, Math.ceil(data.workflow_runs.length / 100));
for (let p=0; p<pages; p++) {
  const raw = {total_count: data.total_count, workflow_runs: data.workflow_runs.slice(p*100, (p+1)*100)};
  const result = spawnSync('/usr/bin/jq', ['-c', jq], {input: JSON.stringify(raw), encoding: 'utf8'});
  if (result.error || result.status !== 0) {
    console.error(result.error || result.stderr); process.exit(result.status || 2);
  }
  process.stdout.write(result.stdout);
}
`, { mode: 0o700 });
    originalPath = process.env['PATH'];
    process.env['PATH'] = `${join(dir, 'bin')}:${originalPath ?? ''}`;
  });

  afterEach(() => {
    if (originalPath === undefined) delete process.env['PATH']; else process.env['PATH'] = originalPath;
    rmSync(dir, { recursive: true, force: true });
  });

  it('finds the deployment beyond a page of unrelated skipped runs', async () => {
    respond([...Array.from({ length: 175 }, (_, i) => run(300 - i)), run(12, 'Deploy', 'success')]);
    const rows = await new GhStore('owner/repo').runsForCommit('main', sha);
    assert.equal(rows.length, 176);
    assert.deepEqual(rows.find((r) => r.workflow === 'Deploy'), {
      id: 12, status: 'completed', conclusion: 'success', headSha: sha,
      workflow: 'Deploy', runAttempt: 1,
      attemptStartedAt: run(12).run_started_at,
    });
    const args = JSON.parse(readFileSync(join(dir, 'arguments.jsonl'), 'utf8').trim()) as string[];
    assert.equal(args[0], 'api');
    assert.ok(args.includes('--paginate'));
    assert.match(args[1] ?? '', new RegExp(`head_sha=${sha}`));
    assert.match(args[1] ?? '', /branch=main/);
  });

  it('keeps ordered attempts and conclusions rather than selecting an older success', async () => {
    respond([run(20, 'Deploy', 'failure'), run(19, 'Deploy', 'success'), run(18, 'Deploy', null)]);
    const rows = await new GhStore('owner/repo').runsForCommit('release/next', sha);
    assert.deepEqual(rows.map((r) => [r.id, r.workflow, r.status, r.conclusion, r.runAttempt]), [
      [20, 'Deploy', 'completed', 'failure', 1],
      [19, 'Deploy', 'completed', 'success', 1],
      [18, 'Deploy', 'in_progress', null, 1],
    ]);
    const args = JSON.parse(readFileSync(join(dir, 'arguments.jsonl'), 'utf8').trim()) as string[];
    assert.match(args[1] ?? '', /branch=release%2Fnext/);
  });

  it('orders a rerun of an older id by its new attempt start, not by id or page position', async () => {
    const rerun = { ...run(10, 'Deploy', 'failure'), run_attempt: 2, run_started_at: '2026-09-23T10:00:00Z' };
    respond([run(21, 'Deploy', 'success'), rerun]);
    const rows = await new GhStore('owner/repo').runsForCommit('main', sha);
    assert.deepEqual(rows.map((r) => [r.id, r.runAttempt, r.conclusion]), [[10, 2, 'failure'], [21, 1, 'success']]);
  });

  it('does not accept another commit or a run missing attempt identity as a complete observation', async () => {
    respond([{ ...run(10, 'Deploy', 'success'), head_sha: 'b'.repeat(40) }]);
    await assert.rejects(new GhStore('owner/repo').runsForCommit('main', sha), /invalid run identity/);
    respond([{ ...run(10), run_attempt: 0 }]);
    await assert.rejects(new GhStore('owner/repo').runsForCommit('main', sha), /invalid run identity/);
  });

  it('distinguishes an empty complete result from an incomplete result or unavailable read', async () => {
    const store = new GhStore('owner/repo');
    respond([]);
    assert.deepEqual(await store.runsForCommit('main', sha), []);
    respond([run(1)], 101);
    await assert.rejects(store.runsForCommit('main', sha), /incomplete|partial/i);
    respond([], 0, 'HTTP 503: unavailable');
    await assert.rejects(store.runsForCommit('main', sha), /503/);
  });
});

describe('the commits of a pull request', () => {
  let dir: string;
  let originalPath: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'agentsys-gh-commits-'));
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'bin', 'gh'), `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] !== 'pr' || args[1] !== 'view' || !args.includes('commits')) { console.error('unexpected gh command'); process.exit(2); }
process.stdout.write(JSON.stringify({ commits: [
  { oid: 'a'.repeat(40), messageHeadline: 'feat: first', messageBody: '', committedDate: '2026-10-01T12:00:00Z' },
  { oid: 'b'.repeat(40), messageHeadline: 'fix: second', messageBody: 'Co-Authored-By: Claude', committedDate: '2026-10-01T12:30:00Z' },
  { oid: 'c'.repeat(40), messageHeadline: 'chore: no date', messageBody: '' },
] }));
`, { mode: 0o700 });
    originalPath = process.env['PATH'];
    process.env['PATH'] = `${join(dir, 'bin')}:${originalPath ?? ''}`;
  });

  afterEach(() => {
    if (originalPath === undefined) delete process.env['PATH']; else process.env['PATH'] = originalPath;
    rmSync(dir, { recursive: true, force: true });
  });

  it('carries the time GitHub says each commit was committed, which the quiet period reads', async () => {
    const commits = await new GhStore('owner/repo').pullCommits(7);
    assert.deepEqual(commits.map((c) => [c.oid.slice(0, 1), c.committedDate]), [['a', '2026-10-01T12:00:00Z'], ['b', '2026-10-01T12:30:00Z'], ['c', undefined]]);
    assert.match(commits[1]!.message, /Co-Authored-By: Claude/);
    assert.equal('committedDate' in commits[2]!, false, 'a commit GitHub gave no date is not given an empty one');
  });
});

describe('who applied a label', () => {
  let dir: string;
  let originalPath: string | undefined;
  const event = (name: string, label: string, actor: string | null) => ({ event: name, label: { name: label }, actor: actor === null ? null : { login: actor } });
  /** gh pages its events; the fake runs the caller's jq over each page, as `gh api --paginate --jq` does. */
  const respond = (pages: unknown[][], error = '') => writeFileSync(join(dir, 'response.json'), JSON.stringify({ pages, error }));

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'agentsys-gh-label-actor-'));
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'bin', 'gh'), `#!${process.execPath}
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
const data = JSON.parse(fs.readFileSync(${JSON.stringify(join(dir, 'response.json'))}, 'utf8'));
fs.appendFileSync(${JSON.stringify(join(dir, 'arguments.jsonl'))}, JSON.stringify(args) + '\\n');
if (data.error) { console.error(data.error); process.exit(1); }
if (args[0] !== 'api' || !args.includes('--paginate') || !args.includes('--jq')) { console.error('unexpected gh command'); process.exit(2); }
const jq = args[args.indexOf('--jq') + 1];
for (const page of data.pages) {
  const result = spawnSync('/usr/bin/jq', ['-c', jq], { input: JSON.stringify(page), encoding: 'utf8' });
  if (result.error || result.status !== 0) { console.error(result.stderr || String(result.error)); process.exit(2); }
  process.stdout.write(result.stdout);
}
`, { mode: 0o700 });
    originalPath = process.env['PATH'];
    process.env['PATH'] = `${join(dir, 'bin')}:${originalPath ?? ''}`;
  });

  afterEach(() => {
    if (originalPath === undefined) delete process.env['PATH']; else process.env['PATH'] = originalPath;
    rmSync(dir, { recursive: true, force: true });
  });

  it('is the actor of the newest labeled event for that label, across pages, past other labels and removals', async () => {
    respond([
      [event('labeled', 'apply-comment', 'first-person'), event('labeled', 'auto', 'someone-else'), event('commented', 'apply-comment', 'noise')],
      [event('unlabeled', 'apply-comment', 'first-person'), event('labeled', 'apply-comment', 'octocat'), event('labeled', 'loop:needs-human', 'octocat')],
    ]);
    assert.equal(await new GhStore('owner/repo').labelActor(750, 'apply-comment'), 'octocat');
    const [call] = readFileSync(join(dir, 'arguments.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]);
    assert.equal(call![1], 'repos/owner/repo/issues/750/events');
  });

  it('is undefined where no event applied the label, or its actor is gone', async () => {
    respond([[event('labeled', 'auto', 'octocat'), event('unlabeled', 'apply-comment', 'octocat')]]);
    assert.equal(await new GhStore('owner/repo').labelActor(750, 'apply-comment'), undefined);
    respond([[event('labeled', 'apply-comment', null)]]);
    assert.equal(await new GhStore('owner/repo').labelActor(750, 'apply-comment'), undefined);
  });

  it('is undefined where the actor is not a login string', async () => {
    respond([[{ event: 'labeled', label: { name: 'apply-comment' }, actor: { login: 42 } }]]);
    assert.equal(await new GhStore('owner/repo').labelActor(750, 'apply-comment'), undefined);
  });

  it('throws where the history cannot be read, which is not the same as nobody having applied it', async () => {
    respond([], 'HTTP 502: Bad Gateway');
    await assert.rejects(() => new GhStore('owner/repo').labelActor(750, 'apply-comment'), /HTTP 502/);
  });
});

describe('the reviews on a pull request, and the account the loop writes as', () => {
  let dir: string;
  let originalPath: string | undefined;
  const respond = (pages: unknown[], error = '') => writeFileSync(join(dir, 'response.json'), JSON.stringify({ pages, error }));

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'agentsys-gh-reviews-'));
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'bin', 'gh'), `#!${process.execPath}
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
const data = JSON.parse(fs.readFileSync(${JSON.stringify(join(dir, 'response.json'))}, 'utf8'));
fs.appendFileSync(${JSON.stringify(join(dir, 'arguments.jsonl'))}, JSON.stringify(args) + '\\n');
if (data.error) { console.error(data.error); process.exit(1); }
const jq = args[args.indexOf('--jq') + 1];
for (const page of data.pages) process.stdout.write(spawnSync('/usr/bin/jq', ['-cr', jq], { input: JSON.stringify(page), encoding: 'utf8' }).stdout);
`, { mode: 0o700 });
    originalPath = process.env['PATH'];
    process.env['PATH'] = `${join(dir, 'bin')}:${originalPath ?? ''}`;
  });

  afterEach(() => {
    if (originalPath === undefined) delete process.env['PATH']; else process.env['PATH'] = originalPath;
    rmSync(dir, { recursive: true, force: true });
  });
  const calls = (): string[][] => readFileSync(join(dir, 'arguments.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]);

  it('lists every review across pages with its author, commit and time, and keeps one whose account is gone', async () => {
    respond([[{ user: { login: 'operator' }, commit_id: 'a1', submitted_at: '2026-01-01T00:00:00Z' }],
      [{ user: null, commit_id: 'b2', submitted_at: '2026-01-02T00:00:00Z' }, { user: { login: 'octocat' }, commit_id: null, submitted_at: null }]]);
    assert.deepEqual(await new GhStore('owner/repo').pullReviews(7), [
      { author: 'operator', commitId: 'a1', submittedAt: '2026-01-01T00:00:00Z' },
      { author: '', commitId: 'b2', submittedAt: '2026-01-02T00:00:00Z' }, { author: 'octocat', commitId: '' },
    ]);
    assert.deepEqual(calls()[0]!.slice(0, 3), ['api', 'repos/owner/repo/pulls/7/reviews', '--paginate']);
  });

  it('reads its login afresh each time it is asked, and fails rather than name nobody', async () => {
    const store = new GhStore('owner/repo');
    respond([{ login: 'operator' }]);
    assert.equal(await store.viewerLogin(), 'operator');
    assert.deepEqual(calls().at(-1), ['api', 'user', '--jq', '.login']);
    respond([{ login: 'another' }]);
    assert.equal(await store.viewerLogin(), 'another', 'the store outlives a pass, so it remembers no account');
    respond([]);
    await assert.rejects(() => store.viewerLogin(), /named no login/);
    respond([], 'HTTP 502');
    await assert.rejects(() => store.viewerLogin(), /HTTP 502/);
    await assert.rejects(() => new GhStore('owner/repo').pullReviews(7), /HTTP 502/);
  });

  it('asks GitHub which kind a number is before it writes a label, and refuses the wrong one', async () => {
    const store = new GhStore('owner/repo');
    const wrote = () => calls().filter((c) => c.includes('-X')).length;
    respond([{ number: 7 }]);
    await assert.rejects(() => store.removeLabel(onPull(7), NEEDS_HUMAN_LABEL), /#7 is a ticket, not a pull request/);
    await assert.rejects(() => store.addLabel(onPull(7), NEEDS_HUMAN_LABEL), /#7 is a ticket, not a pull request/);
    respond([]);
    await assert.rejects(() => store.removeLabel(onPull(7), NEEDS_HUMAN_LABEL), /did not say/);
    assert.equal(wrote(), 0);
    respond([{ number: 7, pull_request: {} }]);
    await assert.rejects(() => store.addLabel(onTicket(7), NEEDS_HUMAN_LABEL), /#7 is a pull request, not a ticket/);
    assert.equal(wrote(), 0);
    await store.removeLabel(onPull(7), NEEDS_HUMAN_LABEL);
    assert.deepEqual(calls().at(-1), ['api', '-X', 'DELETE', 'repos/owner/repo/issues/7/labels/loop%3Aneeds-human']);
    await store.addLabel(onPull(7), STATUS_READY);
    assert.ok(calls().at(-1)!.includes('POST'));
  });
});

describe('text that leaves this machine', () => {
  let dir: string;
  const kept = { PATH: process.env['PATH'], HOME: process.env['HOME'] };
  const sent = (): string => (JSON.parse(readFileSync(join(dir, 'body.json'), 'utf8')) as { body: string }).body;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'agentsys-gh-write-'));
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'bin', 'gh'), `#!${process.execPath}
require('node:fs').writeFileSync(${JSON.stringify(join(dir, 'body.json'))}, require('node:fs').readFileSync(0, 'utf8'));
process.stdout.write('7');
`, { mode: 0o700 });
    process.env['PATH'] = `${join(dir, 'bin')}:${kept.PATH ?? ''}`;
    process.env['HOME'] = '/home/operator';
  });
  afterEach(() => {
    for (const [name, value] of Object.entries(kept)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    rmSync(dir, { recursive: true, force: true });
  });

  // The recorded line, with placeholder names; Pi prints the extension's whole path.
  const line = (home: string) => `Error: Failed to load extension "${home}/pi-plugins/packages/extensions/btw/index.ts": requires Pi 1.0.0 or newer; running Pi is 0.99.2.`;

  it('names no home directory in any comment, issue or pull request, and keeps the rest of the line word for word', async () => {
    const store = new GhStore('owner/repo');
    const body = loopComment({ text: `Pi exited at startup: ${line('/home/operator')}\n/home/operator-2/x and /srv/home/operator/y are other places.\nIt is /home/operator.` });
    const published = `Pi exited at startup: ${line('~')}\n/home/operator-2/x and /srv/home/operator/y are other places.\nIt is ~.`;
    for (const write of [
      () => store.createComment(1, body), () => store.updateComment(1, body),
      () => store.createIssue({ title: 't', body, labels: [] }), () => store.updateIssueBody(1, body),
      () => store.createPull({ base: 'main', head: 'dev', title: 't', body }), () => store.updatePullBody(1, body),
    ]) {
      await write();
      assert.equal(sent(), published);
    }
    const title = (): string => (JSON.parse(readFileSync(join(dir, 'body.json'), 'utf8')) as { title: string }).title;
    for (const write of [
      () => store.createIssue({ title: `no ${homedir()}/x`, body, labels: [] }), () => store.createPull({ base: 'main', head: 'dev', title: `no ${homedir()}/x`, body }),
    ]) {
      await write();
      assert.equal(title(), 'no ~/x');
    }
  });

  it('covers the path of a skill that Pi does not have on disk', async () => {
    const missing = await new PiAdapter('pi', join(homedir(), '.pi/agent/git/manifest-dev')).checkReadiness('review-pr');
    await new GhStore('owner/repo').createComment(1, loopComment({ text: missing!.summary }));
    assert.match(sent(), /skill at ~\/\.pi\/agent\/git\/manifest-dev\/.*SKILL\.md\.$/);
  });
});

describe('who wrote what the loop reads', () => {
  let dir: string;
  let originalPath: string | undefined;
  const answer = (stdout: string, code = 0) => writeFileSync(join(dir, 'bin', 'gh'),
    `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(join(dir, 'args.json'))}, JSON.stringify(process.argv.slice(2)));\nprocess.stdout.write(${JSON.stringify(stdout)}); process.exitCode = ${code};\n`, { mode: 0o700 });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'agentsys-gh-author-'));
    mkdirSync(join(dir, 'bin'));
    originalPath = process.env['PATH'];
    process.env['PATH'] = `${join(dir, 'bin')}:${originalPath ?? ''}`;
  });

  afterEach(() => {
    if (originalPath === undefined) delete process.env['PATH']; else process.env['PATH'] = originalPath;
    rmSync(dir, { recursive: true, force: true });
  });

  it('reports a gh that ends without reading its input as a failed call, not a crash of the process', async () => {
    writeFileSync(join(dir, 'bin', 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
    await assert.rejects(() => new GhStore('owner/repo').createComment(7, loopComment({ text: 'x'.repeat(1_000_000) })), /exited 1/);
  });

  const node = (over: object = {}) => ({
    databaseId: 9, body: 'b', author: { __typename: 'User', login: 'octocat' }, authorAssociation: 'NONE', editor: null, lastEditedAt: null, createdAt: 'T', ...over,
  });
  /** What each way of writing or editing a comment reads as. */
  const WRITERS: Array<[object, object]> = [
    [{}, { author: 'octocat' }],
    [{ lastEditedAt: 'T', editor: { __typename: 'User', login: 'intruder' } }, { author: 'octocat', editedBy: 'intruder' }],
    [{ lastEditedAt: 'T', editor: { __typename: 'User', login: 'octocat' } }, { author: 'octocat', editedBy: 'octocat' }],
    [{ lastEditedAt: 'T', editor: null }, { author: 'octocat', editedBy: '' }],
    [{ author: { __typename: 'Bot', login: 'octocat' } }, { author: 'octocat[bot]' }],
    [{ lastEditedAt: 'T', editor: { __typename: 'Bot', login: 'octocat' } }, { author: 'octocat', editedBy: 'octocat[bot]' }],
  ];

  it('reads who last edited each comment in the one paged query, and tells an app from an account of the same name', async () => {
    answer(WRITERS.map(([over]) => JSON.stringify(node(over))).join('\n'));
    assert.deepEqual(await new GhStore('owner/repo').comments(7), WRITERS.map(([over, read]) => ({ id: 9, body: 'b', createdAt: 'T', trusted: false, ...read, ...(node(over)['lastEditedAt'] ? { editedAt: node(over)['lastEditedAt'] } : {}) })));
    const args = (JSON.parse(readFileSync(join(dir, 'args.json'), 'utf8')) as string[]).join(' ');
    assert.match(args, /^api graphql --paginate /);
    assert.match(args, /comments\(first:100,after:\$endCursor\)/);
    answer(['OWNER', 'MEMBER', 'COLLABORATOR', 'CONTRIBUTOR', undefined].map((authorAssociation) => JSON.stringify(node({ authorAssociation }))).join('\n'));
    assert.deepEqual((await new GhStore('owner/repo').comments(7)).map((c) => c.trusted), [true, true, true, false, false]);
    assert.match(args, /\bauthorAssociation\b/);
  });

  it('reads the same of review-thread comments', async () => {
    answer(JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [{ isResolved: false, comments: { nodes: WRITERS.map(([over]) => node(over)) } }] } } } } }));
    assert.deepEqual((await new GhStore('owner/repo').reviewThreads(7))[0]!.comments, WRITERS.map(([, read]) => ({ body: 'b', ...read })));
  });

  it('carries the author of each open issue and review-thread comment, and leaves it out where the account is gone', async () => {
    answer(JSON.stringify([{ number: 1, title: 't', state: 'OPEN', updatedAt: 't', labels: [], assignees: [], body: '', author: { login: 'octocat' } }]));
    assert.equal((await new GhStore('owner/repo').listOpenIssues())[0]!.author, 'octocat');
    const thread = (author: unknown) => ({ isResolved: false, comments: { nodes: [{ body: 'b', author, commit: null }] } });
    answer(JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [thread({ login: 'octocat' }), thread(null)] } } } } }));
    const threads = await new GhStore('owner/repo').reviewThreads(7);
    assert.deepEqual(threads.map((t) => t.comments), [[{ body: 'b', author: 'octocat' }], [{ body: 'b' }]]);
  });
});

// Holds the decision in docs/adr/20261222-a-grant-covers-the-text-the-person-read.md.
describe('who changed a ticket since it was granted', () => {
  let dir: string;
  let originalPath: string | undefined;
  const args = (): string => (JSON.parse(readFileSync(join(dir, 'args.json'), 'utf8')) as string[]).join(' ');
  const answer = (stdout: string, error = '') => writeFileSync(join(dir, 'bin', 'gh'),
    `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(join(dir, 'args.json'))}, JSON.stringify(process.argv.slice(2)));\nprocess.stdout.write(${JSON.stringify(stdout)}); process.stderr.write(${JSON.stringify(error)}); process.exitCode = ${error ? 1 : 0};\n`, { mode: 0o700 });
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'agentsys-gh-granted-'));
    mkdirSync(join(dir, 'bin'));
    originalPath = process.env['PATH'];
    process.env['PATH'] = `${join(dir, 'bin')}:${originalPath ?? ''}`;
  });
  afterEach(() => {
    if (originalPath === undefined) delete process.env['PATH']; else process.env['PATH'] = originalPath;
    rmSync(dir, { recursive: true, force: true });
  });
  const raw = { number: 20, title: 't', body: 'b', labels: { nodes: [{ name: 'auto' }] }, createdAt: 'T1', lastEditedAt: 'T3',
    authorAssociation: 'MEMBER', author: { __typename: 'User', login: 'octocat' },
    userContentEdits: { pageInfo: { hasNextPage: false }, nodes: [{ editedAt: 'T3', editor: null }] },
    timelineItems: { nodes: [{ __typename: 'LabeledEvent', createdAt: 'T2', actor: { __typename: 'User', login: 'octocat' }, label: { name: 'auto' } }] } };
  const read = { number: 20, title: 't', body: 'b', labels: ['auto'], createdAt: 'T1', openedBy: 'octocat', openedByCollaborator: true, renames: [], edits: [{ at: 'T3', editor: 'ghost' }],
    events: [{ type: 'labeled', label: 'auto', actor: 'octocat', at: 'T2' }] };

  it('reads the text and the history of every granted ticket in one paged query, with the newest edits first', async () => {
    answer(`${JSON.stringify(raw)}\n${JSON.stringify({ ...raw, number: 21 })}\n`);
    assert.deepEqual(await new GhStore('owner/repo').grantedTickets(), [read, { ...read, number: 21 }]);
    assert.match(args(), /^api graphql --paginate .*label=auto .*states:OPEN,labels:\[\$label\]/);
    assert.match(args(), /userContentEdits\(first: 50\)/, 'GitHub lists edits newest first, so the last ones are the oldest');
    assert.match(args(), /authorAssociation author \{ __typename login \}/);
    assert.match(args(), /timelineItems\(last: 100, .*RENAMED_TITLE_EVENT/);
    answer('', 'HTTP 502');
    await assert.rejects(new GhStore('owner/repo').grantedTickets(), /HTTP 502/);
  });

  it('reads one ticket, tells a missing one from a failed read, and never takes an empty answer for unchanged', async () => {
    answer(JSON.stringify(raw));
    assert.deepEqual(await new GhStore('owner/repo').ticketText(20), read);
    answer('', 'gh: Could not resolve to an Issue with the number of 20.');
    assert.equal(await new GhStore('owner/repo').ticketText(20), undefined);
    answer('', 'HTTP 502');
    await assert.rejects(new GhStore('owner/repo').ticketText(20), /HTTP 502/);
    answer('null');
    await assert.rejects(new GhStore('owner/repo').ticketText(20), /without issue #20/);
  });
});

// Holds the decision in docs/adr/20261221-only-the-loops-account-speaks-for-the-loop.md.
describe('which pull requests come from this repository', () => {
  let dir: string;
  let originalPath: string | undefined;
  const calls = (): string[] => readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n');
  const answer = (stdout: string) => writeFileSync(join(dir, 'bin', 'gh'),
    `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(join(dir, 'calls'))}, process.argv.slice(2).join(' ') + '\\n');\nprocess.stdout.write(${JSON.stringify(stdout)});\n`, { mode: 0o700 });
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'agentsys-gh-forks-'));
    mkdirSync(join(dir, 'bin'));
    originalPath = process.env['PATH'];
    process.env['PATH'] = `${join(dir, 'bin')}:${originalPath ?? ''}`;
  });
  afterEach(() => {
    if (originalPath === undefined) delete process.env['PATH']; else process.env['PATH'] = originalPath;
    rmSync(dir, { recursive: true, force: true });
  });
  const listed = (number: number, over: object = {}) => ({ number, headRefName: 'ticket/20', state: 'OPEN', ...over });

  it('asks GitHub whether the branch is in a fork, and takes no answer as a fork', async () => {
    answer(JSON.stringify([listed(1, { isCrossRepository: false }), listed(2, { isCrossRepository: true }), listed(3), listed(4, { isCrossRepository: null })]));
    assert.deepEqual((await new GhStore('owner/repo').listOpenPulls()).map((p) => p.sameRepo), [true, false, false, false]);
    assert.match(calls()[0]!, /isCrossRepository/);
  });

  it('looks a branch up as this repository\'s, so a fork\'s branch of the same name is not returned, and does not crowd it out unsaid', async () => {
    answer(JSON.stringify([listed(1, { isCrossRepository: false }), listed(2, { isCrossRepository: true }), listed(3)]));
    assert.deepEqual((await new GhStore('owner/repo').pullsFromHead('ticket/20')).map((p) => p.number), [1]);
    assert.deepEqual((await new GhStore('owner/repo').openPulls('main', 'ticket/20')).map((p) => p.number), [1]);
    answer(JSON.stringify(Array.from({ length: 1000 }, (_, i) => listed(i + 1, { isCrossRepository: true }))));
    await assert.rejects(new GhStore('owner/repo').pullsFromHead('ticket/20'), /may be invisible/);
    await assert.rejects(new GhStore('owner/repo').openPulls('main', 'ticket/20'), /may be invisible/);
  });

  it('leaves forks out of the merged pull requests of one head, and keeps them among all of them', async () => {
    answer(JSON.stringify([listed(1, { isCrossRepository: false }), listed(2, { isCrossRepository: true })]));
    assert.deepEqual((await new GhStore('owner/repo').mergedPulls('main', 'dev')).map((p) => p.number), [1]);
    assert.deepEqual((await new GhStore('owner/repo').mergedPulls('dev')).map((p) => p.number), [1, 2]);
  });

  it('refuses to merge a fork\'s pull request, whatever the stage believed', async () => {
    for (const isCrossRepository of [true, undefined]) {
      answer(JSON.stringify({ baseRefName: 'dev', isCrossRepository }));
      await assert.rejects(new GhStore('owner/repo').mergePull(2, 'h', { into: 'dev', never: 'main' }), /Refusing to merge PR #2: its branch is in a fork/);
    }
    assert.equal(calls().some((c) => c.startsWith('pr merge')), false);
    answer(JSON.stringify({ baseRefName: 'dev', isCrossRepository: false }));
    await new GhStore('owner/repo').mergePull(2, 'h', { into: 'dev', never: 'main' });
    assert.equal(calls().some((c) => c.startsWith('pr merge 2')), true);
  });
});

describe('a write GitHub turns away for its rate limit', () => {
  let dir: string;
  let originalPath: string | undefined;

  /** A `gh` that answers each call with the next line of a script: an error to print, `ok`, or `=` and what GitHub says. */
  const script = (...answers: string[]): void => { writeFileSync(join(dir, 'answers.json'), JSON.stringify(answers)); };
  const calls = (): string[][] => readFileSync(join(dir, 'calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'agentsys-gh-limit-'));
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'bin', 'gh'), `#!${process.execPath}
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(join(dir, 'calls.jsonl'))}, JSON.stringify(process.argv.slice(2)) + '\\n');
const file = ${JSON.stringify(join(dir, 'answers.json'))};
const [now, ...rest] = JSON.parse(fs.readFileSync(file, 'utf8'));
fs.writeFileSync(file, JSON.stringify(rest));
if (now.startsWith('slow')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
if (now !== 'ok' && now[0] !== '=') { console.error(now); process.exit(1); }
console.log(now === 'ok' ? '77' : now.slice(1));
`, { mode: 0o700 });
    originalPath = process.env['PATH'];
    process.env['PATH'] = `${join(dir, 'bin')}:${originalPath ?? ''}`;
  });

  afterEach(() => {
    if (originalPath === undefined) delete process.env['PATH']; else process.env['PATH'] = originalPath;
    rmSync(dir, { recursive: true, force: true });
  });

  it('is written once GitHub takes it, for each way GitHub says so', async () => {
    script('gh: You have exceeded a secondary rate limit. Please wait a few minutes (HTTP 403)', 'gh: API rate limit exceeded for user ID 1. (HTTP 403)', 'HTTP 429: Too Many Requests', 'gh: was submitted too quickly (HTTP 422)', 'ok');
    assert.equal(await new GhStore('owner/repo', { waitsMs: [1, 1, 1, 1] }).createComment(5, loopComment({ text: 'the review' })), 77);
    assert.equal(calls().length, 5);
    assert.equal(new Set(calls().map((c) => JSON.stringify(c))).size, 1, 'the same write each time');
  });

  it('is given up only when every wait is used, and any other failure is not tried again', async () => {
    // A label write asks first which kind the number is.
    script('=true', 'HTTP 429', 'HTTP 429', 'HTTP 429');
    await assert.rejects(new GhStore('owner/repo', { waitsMs: [1, 1] }).addLabel(onPull(5), STATUS_WORKING), /429/);
    assert.equal(calls().length, 4);
    script('gh: Not Found (HTTP 404)', 'ok');
    await assert.rejects(new GhStore('owner/repo', { waitsMs: [1, 1] }).createComment(5, loopComment({ text: 'x' })), /404/);
    assert.equal(calls().length, 5);
  });

  it('fails at once for a caller a person waits on, and is retried by the loop past the hour a limit takes to reset', async () => {
    script('HTTP 429', 'ok');
    await assert.rejects(new GhStore('owner/repo').createComment(5, loopComment({ text: 'x' })), /429/);
    assert.ok(LOOP_WRITE_RETRIES_MS.reduce((a, b) => a + b, 0) > 3_600_000);
  });

  it('is never tried again when it acts on what was just read, whose conditions may no longer hold', async () => {
    const store = new GhStore('owner/repo', { waitsMs: [1, 1] });
    // What it reads first, where it reads something.
    const acts: Array<[string, () => Promise<unknown>, string?]> = [
      ['merge', () => store.mergePull(5, 'abc', { into: 'dev', never: 'main' }), '={"baseRefName":"dev","isCrossRepository":false}'],
      ['close', () => store.closeIssue(5)],
      ['an operator\'s label', () => store.removeLabel(onPull(5), 'apply-comment'), '=true'],
      ['a grant', () => store.addLabel(onTicket(5), AUTO_LABEL), '=false'],
      ['a claim', () => store.createComment(5, loopComment({ text: 'claimed' }), AT_ONCE)],
      ['a release', () => store.createPull({ base: 'main', head: 'dev', title: 't', body: 'b' }, AT_ONCE)],
      ['a release body', () => store.updatePullBody(5, 'b', AT_ONCE)],
    ];
    for (const [what, act, read] of acts) {
      script(...(read ? [read] : []), 'HTTP 429', 'ok');
      const before = existsSync(join(dir, 'calls.jsonl')) ? calls().length : 0;
      await assert.rejects(act, /429/, what);
      assert.equal(calls().length - before, read ? 2 : 1, what);
    }
    script('=true', 'HTTP 429', 'ok');
    await store.removeLabel(onPull(5), STATUS_WORKING);
  });

  it('is asked about before every try where it must not land late, and stays on disk when the answer is no', async () => {
    const store = new GhStore('owner/repo', { waitsMs: [1, 1, 1], keepIn: join(dir, 'unsent') });
    const asks = (...answers: Array<boolean | string>) => ({ left: answers, still: () => { const a = answers.shift()!; return typeof a === 'string' ? Promise.reject(new Error(a)) : Promise.resolve(a); } });
    const before = (): number => (existsSync(join(dir, 'calls.jsonl')) ? calls().length : 0);
    const kept = (): number => (existsSync(join(dir, 'unsent')) ? readdirSync(join(dir, 'unsent')).length : 0);

    script('HTTP 429', 'HTTP 429', 'ok');
    const yes = asks(true, true, true);
    assert.equal(await store.createComment(5, loopComment({ text: 'a draft' }), yes), 77);
    assert.deepEqual([calls().length, yes.left.length, kept()], [3, 0, 0]);

    // A change ends it: at once with nothing written or kept, or after a wait with the text on disk and named.
    let at = before();
    await assert.rejects(store.createComment(5, loopComment({ text: 'a draft' }), asks(false)), (e: Error) => e instanceof NotWritten && e.kept === undefined);
    assert.deepEqual([before() - at, kept()], [0, 0]);
    script('HTTP 429', 'ok');
    at = before();
    await assert.rejects(store.createComment(5, loopComment({ text: 'a draft' }), asks(true, false)), (e: Error) => e instanceof NotWritten && existsSync(e.kept!) && e.message.includes(e.kept!));
    assert.deepEqual([before() - at, kept()], [1, 1]);

    // A question that got no answer is asked again, for as long as a refused write is tried.
    script('HTTP 429', 'ok');
    at = before();
    assert.equal(await store.createComment(5, loopComment({ text: 'a draft' }), asks('HTTP 429', true, 'HTTP 429', true)), 77);
    assert.deepEqual([before() - at, kept()], [2, 1]);
    at = before();
    await assert.rejects(store.createComment(5, loopComment({ text: 'a draft' }), asks('unreadable', 'unreadable', 'unreadable', 'unreadable')), /unreadable; .*kept in/s);
    assert.deepEqual([before() - at, kept()], [0, 2]);
  });

  it('says in the log what waits and until when', async () => {
    script('HTTP 429', 'ok');
    const log: string[] = [];
    const from = Date.now();
    await new GhStore('owner/repo', { waitsMs: [20], log: (line) => log.push(line) }).createComment(5, loopComment({ text: 'the review' }));
    const told = /^github: rate limited on a comment on #5; trying again at (\S+) \(try 2 of 2\)$/.exec(log.join('\n'));
    assert.ok(told, log.join('\n'));
    assert.ok(Date.parse(told[1]!) >= from + 20 && Date.parse(told[1]!) <= Date.now() + 20);
  });

  it('is on disk before the wait starts, and gone once GitHub took it', async () => {
    script('HTTP 429', 'HTTP 429', 'ok');
    const kept: string[][] = [];
    const store = new GhStore('owner/repo', { waitsMs: [1, 1], keepIn: join(dir, 'unsent'), log: () => kept.push(readdirSync(join(dir, 'unsent'))) });
    assert.equal(await store.createComment(5, loopComment({ text: 'the review' })), 77);
    assert.equal(kept.length, 2);
    assert.deepEqual([kept[0]!.length, kept[1]], [1, kept[0]], 'one file, whatever the number of waits');
    assert.deepEqual(readdirSync(join(dir, 'unsent')), []);

    // Something else going wrong after a wait loses no more than the limit does.
    script('HTTP 429', 'HTTP 502');
    await assert.rejects(store.createComment(5, loopComment({ text: 'the review' })), /502.*kept in .*unsent/s);
    assert.equal(readdirSync(join(dir, 'unsent')).length, 1);
    // What every pass writes anew is not worth a file.
    script('=true', 'HTTP 429', 'HTTP 429', 'HTTP 429', 'HTTP 429', 'HTTP 429', 'HTTP 429');
    await assert.rejects(store.addLabel(onPull(5), STATUS_WORKING), /429/);
    await assert.rejects(store.updateComment(5, loopComment({ text: 'the status' }), EVERY_PASS), /429/);
    assert.equal(readdirSync(join(dir, 'unsent')).length, 1);
  });

  it('waits no longer when the stop came while GitHub was turning it away', { timeout: 20_000 }, async () => {
    const stopping = new AbortController();
    const log: string[] = [];
    script('slow HTTP 429', 'HTTP 429', 'ok');
    const write = new GhStore('owner/repo', { waitsMs: [600_000, 600_000], signal: stopping.signal, log: (line) => log.push(line), keepIn: join(dir, 'unsent') }).createComment(5, loopComment({ text: 'the review' }));
    while (!existsSync(join(dir, 'calls.jsonl'))) await new Promise((r) => setTimeout(r, 2));
    stopping.abort();
    await assert.rejects(write, /429.*kept in/s);
    assert.deepEqual([calls().length, readdirSync(join(dir, 'unsent')).length], [2, 1]);
  });

  it('is tried once more when the loop is asked to stop, then fails with what it was to say kept on disk', async () => {
    const stopping = new AbortController();
    const log: string[] = [];
    const store = new GhStore('owner/repo', { waitsMs: [600_000, 600_000], signal: stopping.signal, log: (line) => log.push(line), keepIn: join(dir, 'unsent') });
    script('HTTP 429', 'HTTP 429', 'ok');
    const write = store.createComment(5, loopComment({ text: 'the review' }));
    while (log.length === 0) await new Promise((r) => setTimeout(r, 2));
    stopping.abort();
    await assert.rejects(write, /429.*what it was to say is kept in .*unsent/s);
    assert.equal(calls().length, 2);
    const [kept] = readdirSync(join(dir, 'unsent'));
    assert.deepEqual((JSON.parse(readFileSync(join(dir, 'unsent', kept!), 'utf8')) as { what: string; input: unknown }).input, { body: 'the review' });
    assert.match(log.at(-1)!, /gave up on a comment on #5 after 2 tries.*unsent/);

    script('HTTP 429', 'ok');
    const second = new GhStore('owner/repo', { waitsMs: [600_000], signal: AbortSignal.abort() });
    await assert.rejects(second.createComment(6, loopComment({ text: 'x' })), /429/, 'a write begun after the stop has one try');
  });
});
