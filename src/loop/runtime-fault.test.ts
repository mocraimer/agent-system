import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { sandbox } from '../core/testkit.js';
import type { Sandbox } from '../core/testkit.js';
import { PiAdapter } from '../adapters/pi.js';
import { runPass } from './pass.js';
import type { PassDeps } from './pass.js';
import { FakeCommands, FakeRepo, FakeStore, FIXTURE_FLOOR, SHA, fixtureRules } from './testkit.js';
import { writeFloor } from '../core/floor.js';
import { renderReviewMarker } from './markers.js';

// The recorded stderr of a Pi whose extension failed to load (plugin path shortened).
const CAUSE = 'Error: Failed to load extension "<pi-plugins>/packages/extensions/btw/index.ts": Failed to load extension: @example/pi-btw requires Pi 1.0.0 or newer; running Pi is 0.99.2.';

/**
 * A Pi that writes the recorded stderr until `repair` is called, and either exits at
 * startup or stays up without registering the skill.
 */
function brokenPi(root: string, staysUp: boolean) {
  const skill = join(root, 'claude-plugins/manifest-dev-tools/skills/review-pr');
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, 'SKILL.md'), 'fixture');
  const bin = join(root, 'pi');
  const repaired = join(root, 'repaired');
  const starts = join(root, 'starts');
  const requests = join(root, 'requests');
  writeFileSync(bin, [
    '#!/usr/bin/env node',
    `const fs = require('node:fs'); const repaired = ${JSON.stringify(repaired)};`,
    `fs.appendFileSync(${JSON.stringify(starts)}, 'x');`,
    `if (!fs.existsSync(${JSON.stringify(repaired)})) { process.stderr.write(${JSON.stringify(`${CAUSE}\n`)}); ${staysUp ? '' : 'process.exit(1); '}}`,
    "require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {",
    `  fs.appendFileSync(${JSON.stringify(requests)}, line + '\\n');`,
    "  process.stdout.write(JSON.stringify({ type: 'response', id: JSON.parse(line).id, success: true, data: { commands: fs.existsSync(repaired) ? [{ name: 'skill:review-pr' }] : [] } }) + '\\n');",
    '});',
  ].join('\n'));
  chmodSync(bin, 0o755);
  return {
    adapter: new PiAdapter(bin, root),
    repair: (): void => writeFileSync(repaired, ''),
    starts: (): number => (existsSync(starts) ? readFileSync(starts, 'utf8').length : 0),
    requests: (): string => (existsSync(requests) ? readFileSync(requests, 'utf8') : ''),
  };
}

/** Readiness asks the Pi stub; every other path is scripted. */
class PiReadiness extends FakeCommands {
  constructor(private readonly pi: PiAdapter) { super(); }
  override readiness(runtime: string, entry?: 'skill' | 'review-pr' | 'prompt') {
    return runtime === 'pi-local' ? this.pi.checkReadiness(entry) : super.readiness(runtime);
  }
}

let box: Sandbox | undefined;
beforeEach(() => { box = sandbox(); writeFloor(FIXTURE_FLOOR); });
afterEach(() => { box?.cleanup(); box = undefined; });

function setup(claudeCanReview: boolean, staysUp = false) {
  const store = new FakeStore();
  store.addIssue({ number: 1, labels: ['effort', 'effort:home'] });
  store.addIssue({ number: 20, labels: ['type:bug', 'auto', 'shaped', 'effort:home'] });
  store.addPull({ number: 20, headRefOid: SHA('runtime-fault') });
  const pi = brokenPi(box!.root, staysUp);
  const commands = new PiReadiness(pi.adapter);
  if (!claudeCanReview) commands.deniedRuntimes.add('claude-local');
  const d: PassDeps = { store, commands, repo: new FakeRepo(), rules: fixtureRules() };
  const pass = () => runPass(d, { dryRun: false });
  return { store, commands, pi, pass, repo: d.repo as FakeRepo };
}

/** The loop's own fallback review of PR #20 at its head, by the author's model family. */
function reviewedBySameFamily(store: FakeStore, commands: FakeCommands): void {
  const bodyDigest = createHash('sha256').update(store.pulls[0]!.body).digest('hex');
  const comment = store.addComment(20, `x\n${renderReviewMarker({ sha: SHA('runtime-fault'), findings: 0, independent: false, reviewer: 'model-same·high', bodyDigest })}`);
  commands.loops.push({ taskId: 'earlier-review', record: { wrote: `comment ${comment.id}` } });
}

const faultIssues = (store: FakeStore) => store.writes.filter((w) => w.kind === 'issue');

describe('a runtime that cannot start (ticket #11)', () => {
  for (const staysUp of [false, true]) it(`is named once in one fault issue, dispatches nothing to it, and stalls no stage over three passes (${staysUp ? 'starts without the skill' : 'exits at startup'})`, async () => {
    const { store, commands, pi, pass } = setup(false, staysUp);
    const reports = [];
    for (let i = 0; i < 3; i++) reports.push(await pass());
    assert.equal(commands.dispatched.filter((x) => x.runtime === 'pi-local').length, 0, 'no task dispatch reached pi-local');
    assert.equal(pi.starts(), 3, 'one probe per pass, however many options and items ask');
    assert.doesNotMatch(pi.requests(), /"type":"prompt"/, 'and no prompt');
    const opened = faultIssues(store);
    assert.equal(opened.length, 1, `one fault issue, not one per pass or per stage: ${JSON.stringify(store.issues.filter((x) => opened.some((o) => o.target === x.number)).map((x) => x.title))}`);
    const issue = store.issues.find((x) => x.number === opened[0]!.target)!;
    assert.match(issue.title, /pi-local/);
    assert.ok(issue.body.includes(CAUSE), 'the stderr line, word for word');
    assert.match(issue.body, staysUp ? /Next: Check that skill commands are enabled/ : /Next: Run `.*--no-session.*` by hand/, 'and the next action');
    assert.equal(store.writes.filter((w) => w.kind === 'update-issue' && w.target === issue.number).length, 2, 'later passes update it');
    for (const r of reports) assert.notEqual(r.classification, 'stalled');
    assert.equal(reports.flatMap((r) => r.faults).filter((f) => f.kind === 'stalled').length, 0, 'no stage stall repeats the cause');
    const item = reports[2]!.stages.find((s) => s.stage === 'review')!.items.find((x) => x.ref === 'PR #20')!;
    assert.ok((item.blocked ?? item.reason).includes(CAUSE), 'the waiting item carries the runtime\'s cause');
  });

  it('publishes its words only inside the issue\'s fenced evidence, and keeps them in the local pass log', async () => {
    const { store, commands, repo } = setup(false);
    const log: string[] = [];
    const report = await runPass({ store, commands, repo, rules: fixtureRules(), log: (l) => log.push(l) }, { dryRun: false });
    const issue = store.issues.find((x) => x.number === faultIssues(store)[0]!.target)!;
    const [before, inside, after] = issue.body.split(/^```$/m);
    assert.ok(inside!.includes(CAUSE));
    assert.ok(!before!.includes('Failed to load') && !after!.includes('Failed to load'), issue.body);
    const comments = [...store.commentsBy.values()].flat().map((c) => c.body);
    assert.ok(comments.some((c) => c.includes('waits on pi-local, not ready')), 'the status comment says what the item waits on');
    assert.deepEqual(comments.filter((c) => c.includes('Failed to load')), []);
    assert.doesNotMatch(report.because, /Failed to load/);
    assert.ok(log.join('\n').includes(CAUSE));
  });

  // A review the loop could only have done by the author's own model family waits for an independent
  // tier: planning blocks it, so nothing is dispatched and nothing is acted on.
  it('stalls no stage through an item that planning blocked on the runtime', async () => {
    const { store, commands, pass } = setup(true);
    reviewedBySameFamily(store, commands);
    const reports = [];
    for (let i = 0; i < 3; i++) reports.push(await pass());
    assert.deepEqual(reports.flatMap((r) => r.faults.map((f) => `${f.stage} ${f.kind}`)), ['runtime error', 'runtime error', 'runtime error'], 'the runtime\'s own fault and no stall');
    for (const r of reports) {
      const item = r.stages.find((s) => s.stage === 'review')!.items.find((x) => x.ref === 'PR #20')!;
      assert.equal(item.decision, 'blocked');
      assert.match(item.reason, /^reviewed at head, not independent; no independent tier reachable/);
      assert.deepEqual(item.heldBy, ['pi-local']);
    }
  });

  it('still stalls a stage whose item waits on something else', async () => {
    const { store, commands, pi, pass } = setup(true);
    reviewedBySameFamily(store, commands);
    pi.repair();
    commands.refuse.add('pi-local');
    const reports = [];
    for (let i = 0; i < 3; i++) reports.push(await pass());
    assert.deepEqual(reports[2]!.faults.map((f) => `${f.stage} ${f.kind}`), ['review stalled']);
  });

  it('lets items run on another option meanwhile', async () => {
    const { commands, pass } = setup(true);
    await pass();
    assert.deepEqual(commands.dispatched.map((x) => x.runtime), ['claude-local']);
  });

  it('dispatches to the runtime on the first pass after the repair, and closes the issue under the usual rule', async () => {
    const { store, commands, pi, pass } = setup(false);
    await pass();
    const [opened] = faultIssues(store);
    pi.repair();
    await pass();
    assert.equal(commands.dispatched.filter((x) => x.runtime === 'pi-local').length, 1, 'no operator command needed');
    assert.equal(store.issues.find((x) => x.number === opened!.target)?.state.toUpperCase(), 'OPEN', 'one clean pass is not yet two');
    await pass();
    assert.equal(store.issues.find((x) => x.number === opened!.target)?.state.toUpperCase(), 'CLOSED');
  });

  it('is asked once in a pass with nothing to dispatch, so its issue stays open while it is broken and closes once it starts', async () => {
    const { store, pi, pass } = setup(false);
    await pass();
    const issue = store.issues.find((x) => x.number === faultIssues(store)[0]!.target)!;
    store.pulls = [];
    for (let i = 2; i <= 4; i++) {
      await pass();
      assert.equal(pi.starts(), i, 'one start for this pass');
    }
    assert.equal(issue.state, 'OPEN');
    assert.equal(store.writes.filter((w) => w.kind === 'update-issue' && w.target === issue.number).length, 3);
    pi.repair();
    await pass();
    assert.equal(issue.state, 'OPEN');
    await pass();
    assert.equal(issue.state, 'CLOSED');
    await pass();
    assert.equal(pi.starts(), 6, 'and it is not asked again once the fault is closed');
  });

  it('is not cleared by a pass that could not read its policy', async () => {
    const { store, repo, pass } = setup(false);
    await pass();
    const issue = store.issues.find((x) => x.number === faultIssues(store)[0]!.target)!;
    repo.storeConfig = 'unreadable';
    for (let i = 0; i < 3; i++) await pass();
    assert.equal(issue.state, 'OPEN');
  });

  it('closes its issue under the usual rule once the store configuration no longer names the runtime', async () => {
    const { store, pi, repo, pass } = setup(false);
    await pass();
    const issue = store.issues.find((x) => x.number === faultIssues(store)[0]!.target)!;
    repo.storeConfig = repo.storeConfig.split('\n').filter((l) => !l.includes('| pi-local |')).join('\n')
      .replace('| claude | 3 | claude-local |', '| claude | 1 | claude-local |');
    await pass();
    await pass();
    assert.equal(issue.state, 'CLOSED');
    assert.equal(pi.starts(), 1, 'a runtime out of the configuration is not started');
  });
});
