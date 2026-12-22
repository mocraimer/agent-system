import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, it } from 'node:test';
import { ClaudeLocalAdapter } from '../adapters/claude-local.js';
import { PiAdapter } from '../adapters/pi.js';
import type { RuntimeAdapter } from '../adapters/types.js';
import { createGrant } from '../core/authority.js';
import { writeFloor } from '../core/floor.js';
import { listRuns } from '../core/run.js';
import { OPERATOR, sandbox } from '../core/testkit.js';
import type { Sandbox } from '../core/testkit.js';
import { retainedReply } from './context.js';
import { GitRepo } from './git.js';
import { coordinatorCommands, runPass } from './pass.js';
import { FakeRuntime, FakeStore, FIXTURE_FLOOR, fixtureRules, fixtureStoreConfig } from './testkit.js';

/*
 * Five reviews at once through the real pi and claude-local adapters and a real clone,
 * onto stand-in binaries (docs/adr/20261221-runs-dispatch-concurrently.md). Each binary
 * waits until all five are running, so the test hangs, and fails, if any two run in turn.
 */

let box: Sandbox;
beforeEach(() => { box = sandbox(); writeFloor(FIXTURE_FLOOR); });
afterEach(() => box.cleanup());

it('five reviews on pi and claude-local run at once, each in its own worktree, evidence directory and environment', { timeout: 60_000 }, async () => {
  const at = (...parts: string[]): string => join(box.root, 'fixture', ...parts);
  mkdirSync(at('seen'), { recursive: true });
  const git = (...args: string[]): string => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...args], { cwd: at(), encoding: 'utf8', stdio: 'pipe' }).trim();
  git('init', '-q', '-b', 'dev', 'origin');
  mkdirSync(at('origin', 'tickets'));
  writeFileSync(at('origin', 'tickets', 'store-config.md'), fixtureStoreConfig({ defaultRung: 4, typeRows: [], limitRows: ['| concurrent runs | 5 |'] }));
  git('-C', 'origin', 'add', '.');
  git('-C', 'origin', 'commit', '-qm', 'policy');
  const store = new FakeStore();
  for (const n of [1, 2, 3, 4, 5]) {
    git('-C', 'origin', 'checkout', '-q', '-b', `ticket/${n}`, 'dev');
    writeFileSync(at('origin', 'change.txt'), `change ${n}`);
    git('-C', 'origin', 'add', '.');
    git('-C', 'origin', 'commit', '-qm', `change ${n}`);
    const head = git('-C', 'origin', 'rev-parse', 'HEAD');
    git('-C', 'origin', 'update-ref', `refs/pull/${n}/head`, head);
    // The last two were written by a pi-family model, so a claude-local tier reviews them.
    store.addPull({ number: n, headRefOid: head }, n > 3 ? 'feat: x\n\nCo-Authored-By: GPT-6 <noreply@openai.com>' : undefined);
  }
  git('clone', '-q', at('origin'), 'clone');
  git('-C', 'clone', 'remote', 'set-url', 'origin', 'https://github.com/example-org/larkspur.git');
  git('-C', 'clone', 'config', `url.${at('origin')}.insteadOf`, 'https://github.com/example-org/larkspur.git');

  // Both stand-ins note where they ran, wait for all five, then reply with the review they were asked for.
  const work = `
const fs = require('node:fs'); const path = require('node:path'); const { execFileSync } = require('node:child_process');
const seen = ${JSON.stringify(at('seen'))};
const review = (prompt, end) => {
  const token = /run=([0-9a-f]{16})/.exec(prompt)[1];
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(seen, String(process.pid)), JSON.stringify({ kind: path.basename(__filename), cwd: process.cwd(), head,
    change: fs.readFileSync('change.txt', 'utf8'), env: { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, state: process.env.AGENTSYS_STATE } }));
  const wait = setInterval(() => {
    if (fs.readdirSync(seen).length < 5) return;
    clearInterval(wait);
    end('Reviewed.\\nREVIEW_RESULT head=' + head + ' findings=0 run=' + token);
  }, 20);
};`;
  writeFileSync(at('claude'), `#!${process.execPath}
${work}
const args = process.argv.slice(2);
if (args[0] === 'auth') { console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }
review(args[args.indexOf('-p') + 1], (result) => { console.log(JSON.stringify({ type: 'result', is_error: false, result, session_id: 's' })); });
`, { mode: 0o755 });
  writeFileSync(at('pi'), `#!${process.execPath}
if (process.argv.includes('--version')) { console.log('0.0.0-fixture'); process.exit(0); }
${work}
const reply = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.type === 'get_commands') reply({ type: 'response', id: m.id, command: m.type, success: true, data: { commands: [{ name: 'skill:auto' }, { name: 'skill:review-pr' }] } });
  else if (m.type === 'get_state') reply({ type: 'response', id: m.id, command: m.type, success: true, data: { sessionId: 'session-' + process.pid, model: { id: 'model-other-1' }, thinkingLevel: 'high' } });
  else if (m.type === 'prompt') { reply({ type: 'response', id: m.id, command: m.type, success: true }); reply({ type: 'agent_start' }); review(m.message, (text) => { reply({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }] } }); reply({ type: 'agent_end' }); reply({ type: 'agent_settled' }); }); }
});
`, { mode: 0o755 });
  for (const skill of ['manifest-dev/skills/auto', 'manifest-dev-tools/skills/review-pr']) {
    mkdirSync(at('claude-plugins', skill), { recursive: true });
    writeFileSync(at('claude-plugins', skill, 'SKILL.md'), 'fixture');
  }
  writeFileSync(at('package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0' }));

  createGrant(OPERATOR, {
    repos: [store.repo], workClasses: ['loop-review'], triggerSources: [`agentsys-loop:${store.repo}`], actions: ['review'], runtimes: ['pi-local', 'claude-local'],
    profiles: ['default'], perTask: { maxAttempts: 1, maxConcurrentRuns: 1, maxPaidCallUsd: 0 }, aggregate: { maxDispatchesPerWindow: 10, windowHours: 24, maxConcurrentRuns: 5 }, reason: 'fixture',
  });
  const usage = (subscription: string) => new FakeRuntime('pi-local', undefined, undefined, subscription);
  let readinessChecks = 0;
  const factory = (runtime: string): RuntimeAdapter => {
    const adapter: RuntimeAdapter = runtime === 'pi-local' ? new PiAdapter(at('pi'), at(), usage('openai-codex')) : new ClaudeLocalAdapter(at('claude'), usage('claude-max'));
    const check = adapter.checkReadiness.bind(adapter);
    adapter.checkReadiness = (entry) => { readinessChecks++; return check(entry); };
    return adapter;
  };
  const report = await runPass({ repo: new GitRepo(at('clone')), store, commands: coordinatorCommands(factory), rules: fixtureRules() }, { dryRun: false, stages: ['review'] });

  assert.deepEqual(report.stages[0]!.items.map((i) => [i.ref, i.produced, i.blocked]), [1, 2, 3, 4, 5].map((n) => [`PR #${n}`, true, undefined]));
  const seen = readdirSync(at('seen')).map((f) => JSON.parse(readFileSync(at('seen', f), 'utf8')) as { kind: string; cwd: string; head: string; change: string });
  assert.deepEqual(seen.map((s) => s.kind).sort(), ['claude', 'claude', 'pi', 'pi', 'pi']);
  assert.equal(new Set(seen.map((s) => s.cwd)).size, 5, 'a worktree each');
  assert.deepEqual(seen.map((s) => s.change).sort(), [1, 2, 3, 4, 5].map((n) => `change ${n}`), 'each checked out its own pull request');
  const runs = listRuns();
  assert.equal(new Set(runs.map((r) => r.evidenceDir)).size, 5, 'an evidence directory each');
  for (const run of runs) {
    assert.equal(run.status, 'completed');
    assert.match(retainedReply(run) ?? '', new RegExp(`head=${run.loop!.head} findings=0 run=${run.loop!.resultToken}$`), 'a run\'s evidence is about its own pull request');
  }
  assert.equal(readinessChecks, 2 + 2, 'the pass asks each runtime once, and each claude-local dispatch once more');
  assert.equal(git('-C', 'clone', 'worktree', 'list').split('\n').length, 1);
  assert.ok(existsSync(at('clone')));
});
