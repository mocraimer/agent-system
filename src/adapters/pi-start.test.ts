import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { PiAdapter, PiTeardownError, processGroupAbsent } from './pi.js';
import type { PiWaits } from './pi.js';
import { withoutSigkill } from '../core/testkit.js';

// How Pi fails to start, from recorded runs: Pi 1.10.0 with a model several
// authenticated providers offer, and a Pi whose extension failed to load.
const AMBIGUOUS = 'Error: Model "gpt-6.1-terra" is ambiguous across providers: openai-codex/gpt-6.1-terra, openai/gpt-6.1-terra. More than one matching provider is authenticated. Use --provider or provider/model.';
const EXTENSION = 'Error: Failed to load extension "<pi-plugins>/packages/extensions/btw/index.ts": Failed to load extension: @example/pi-btw requires Pi 1.0.0 or newer; running Pi is 0.99.2.';

const scratch: string[] = [];
after(() => { for (const dir of scratch) rmSync(dir, { recursive: true, force: true }); });

type Behaviour =
  | { kind: 'exit-at-start'; stderr: string; code: number }
  | { kind: 'silent'; ignoresTerm?: boolean }
  | { kind: 'no-skill'; stderr?: string }
  | { kind: 'exit-after-prompt'; stderr: string }
  /** Exits once it has acknowledged the prompt; or settles it or not, and exits when asked for its state. */
  | { kind: 'exit-after-ack'; stderr: string }
  | { kind: 'exit-on-state'; stderr: string; settles: boolean }
  /** Exits at startup with the error between pages of warnings and one more, or leaves a process of its group to write the error. */
  | { kind: 'exit-noisy'; stderr: string }
  | { kind: 'exit-late-words'; stderr: string }
  /** Never acknowledges the prompt, and ignores the stop signal. */
  | { kind: 'mute-prompt' }
  | { kind: 'healthy' }
  /** Starts a process of its own session on the prompt, then acknowledges it or not. */
  | { kind: 'escapes'; acknowledges: boolean };

/**
 * A Pi stand-in that records every start's argv and every request, and behaves as
 * told. The behaviour is read from a file on each start, so a test can repair it.
 */
function stubPi(initial: Behaviour, waits: Partial<PiWaits> = {}, teardownMs = 5_000) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-start-'));
  scratch.push(dir);
  for (const skill of ['claude-plugins/manifest-dev/skills/auto', 'claude-plugins/manifest-dev-tools/skills/review-pr']) {
    mkdirSync(join(dir, skill), { recursive: true });
    writeFileSync(join(dir, skill, 'SKILL.md'), 'fixture', 'utf8');
  }
  const bin = join(dir, 'pi');
  const behaviourFile = join(dir, 'behaviour.json');
  const starts = join(dir, 'starts.jsonl');
  const requests = join(dir, 'requests.jsonl');
  const pids = join(dir, 'pids');
  const escaped = join(dir, 'escaped.pid');
  const setBehaviour = (b: Behaviour): void => writeFileSync(behaviourFile, JSON.stringify(b), 'utf8');
  setBehaviour(initial);
  writeFileSync(bin, [
    '#!/usr/bin/env node',
    "const { appendFileSync, readFileSync, writeFileSync } = require('node:fs');",
    `appendFileSync(${JSON.stringify(pids)}, process.pid + '\\n');`,
    `appendFileSync(${JSON.stringify(starts)}, JSON.stringify(process.argv.slice(2)) + '\\n');`,
    `const b = JSON.parse(readFileSync(${JSON.stringify(behaviourFile)}, 'utf8'));`,
    "if (b.kind === 'exit-at-start') { process.stderr.write(\"Warning: No project session found; creating a new session.\\n\" + b.stderr + '\\n'); process.exit(b.code); }",
    "if (b.kind === 'exit-noisy') { process.stderr.write('Warning: extension notice\\n'.repeat(3000) + b.stderr + '\\nWarning: shutting down\\n', () => process.exit(1)); return; }",
    "if (b.kind === 'exit-late-words') { process.stderr.write('Warning: extension notice\\n'); require('node:child_process').spawn('sh', ['-c', 'sleep 0.2; printf \"%s\\\\n\" \"$0\" >&2', b.stderr], { stdio: ['ignore', 'ignore', 'inherit'] }).unref(); process.exit(1); }",
    "if (b.kind === 'no-skill' && b.stderr) process.stderr.write(b.stderr + '\\n');",
    "if (b.kind === 'silent') setInterval(() => {}, 1000);",
    "if (b.ignoresTerm || b.kind === 'mute-prompt') { setInterval(() => {}, 1000); process.on('SIGTERM', () => {}); }",
    "const reply = (m) => process.stdout.write(JSON.stringify(m) + '\\n');",
    "require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {",
    `  appendFileSync(${JSON.stringify(requests)}, line + '\\n');`,
    '  const msg = JSON.parse(line);',
    "  if (b.kind === 'silent') return;",
    "  if (msg.type === 'get_commands') reply({ type: 'response', id: msg.id, command: msg.type, success: true, data: { commands: b.kind === 'no-skill' ? [] : [{ name: 'skill:auto' }, { name: 'skill:review-pr' }] } });",
    "  if (msg.type === 'prompt' && b.kind === 'exit-after-prompt') { process.stderr.write(b.stderr + '\\n'); process.exit(1); }",
    "  if (msg.type === 'prompt' && b.kind === 'mute-prompt') return;",
    "  if (msg.type === 'prompt' && b.kind === 'escapes') {",
    "    const child = require('node:child_process').spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });",
    `    writeFileSync(${JSON.stringify(escaped)}, String(child.pid));`,
    "    if (!b.acknowledges) { reply({ type: 'agent_settled' }); return; }",
    '  }',
    "  const die = () => process.stderr.write(b.stderr + '\\n', () => process.exit(1));",
    "  if (msg.type === 'get_state' && b.kind === 'exit-on-state') return die();",
    "  if (msg.type === 'prompt') reply({ type: 'response', id: msg.id, command: msg.type, success: true });",
    "  if (msg.type === 'prompt' && b.kind === 'exit-after-ack') return die();",
    "  if (msg.type === 'prompt' && b.settles !== false) reply({ type: 'agent_settled' });",
    "  if (msg.type === 'get_state') reply({ type: 'response', id: msg.id, command: msg.type, success: true, data: { sessionId: 'session-fixture' } });",
    '});',
  ].join('\n'), 'utf8');
  chmodSync(bin, 0o755);
  const adapter = new PiAdapter(bin, dir, undefined, undefined, teardownMs, waits);
  const startArgs = (): string[][] => (existsSync(starts) ? readFileSync(starts, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]) : []);
  const sent = (): string => (existsSync(requests) ? readFileSync(requests, 'utf8') : '');
  const lastPid = (): number => Number(readFileSync(pids, 'utf8').trim().split('\n').pop());
  const escapedPid = (): number => Number(readFileSync(escaped, 'utf8'));
  return {
    adapter, setBehaviour, startArgs, sent, lastPid, escapedPid,
    input: (entry: 'skill' | 'review-pr' | 'prompt' = 'prompt') => ({
      taskId: 'task-start', runId: `run-${entry}`, task: 'Exercise a start', repoPath: dir,
      evidenceDir: join(dir, `evidence-${entry}-${Math.random().toString(36).slice(2)}`), settings: {},
      sessionId: 'session-fixture', timeoutMs: 1_000, entry,
      approvedTier: { model: 'gpt-6.1-terra', effort: 'high' },
    }),
  };
}

describe('every Pi start names the metered provider', () => {
  it('passes the subscription admission meters as --provider on dispatch and on the readiness probe', async () => {
    const pi = stubPi({ kind: 'healthy' });
    assert.equal(await pi.adapter.checkReadiness('review-pr'), undefined);
    const result = await pi.adapter.dispatch(pi.input('prompt'));
    assert.equal(result.outcome.kind, 'completed');
    const [probe, dispatch] = pi.startArgs();
    assert.deepEqual(probe!.slice(0, 6), ['--mode', 'rpc', '--provider', 'openai-codex', '--model', probe![5]]);
    assert.deepEqual(probe!.slice(6), ['--no-session', '--offline'], 'the probe keeps no session and saves no refreshed catalogue');
    assert.deepEqual(dispatch!.slice(0, 6), ['--mode', 'rpc', '--provider', 'openai-codex', '--model', 'gpt-6.1-terra']);
    assert.equal(pi.adapter.capabilities.subscriptionId, 'openai-codex');
  });

  it('refuses vendor-default, which would let Pi choose an unmetered provider', async () => {
    const pi = stubPi({ kind: 'healthy' });
    const { approvedTier: _unused, ...untiered } = pi.input('prompt');
    await assert.rejects(pi.adapter.dispatch({ ...untiered, settings: { model: 'vendor-default' } }), /metered provider/);
    assert.deepEqual(pi.startArgs(), [], 'Pi was never started');
  });
});

describe('a Pi start that fails ends known and at once', () => {
  for (const entry of ['prompt', 'skill'] as const) {
    it(`reports a Pi that exits at startup within 2s, with its Error line word for word (${entry} entry)`, { timeout: 5_000 }, async () => {
      const pi = stubPi({ kind: 'exit-at-start', stderr: AMBIGUOUS, code: 1 });
      const input = pi.input(entry);
      const startedAt = Date.now();
      const result = await pi.adapter.dispatch(input);
      const elapsed = Date.now() - startedAt;
      assert.ok(elapsed < 2_000, `returned ${elapsed}ms after start, the stub exits at once`);
      assert.equal(result.outcome.kind, 'checks-failed');
      assert.equal(result.outcome.promptNotSent, true);
      assert.equal(result.outcome.details?.['startFailure'], 'exited-at-startup');
      assert.ok(result.outcome.summary.includes(AMBIGUOUS), result.outcome.summary);
      assert.match(result.outcome.summary, /exited at startup \(exit code 1\) before answering get_commands/);
      assert.match(result.outcome.summary, /No task prompt was sent/);
      assert.doesNotMatch(pi.sent(), /"type":"prompt"/);
      const reconciled = await pi.adapter.reconcile('session-fixture', input.evidenceDir);
      assert.equal(reconciled.kind, 'checks-failed');
      assert.equal(reconciled.promptNotSent, true);
    });
  }

  it('tells "no answer in time" from "exited" when Pi is still running at the deadline', { timeout: 5_000 }, async () => {
    const pi = stubPi({ kind: 'silent' }, { commandsMs: 400 });
    const input = pi.input('prompt');
    const result = await pi.adapter.dispatch(input);
    assert.equal(result.outcome.kind, 'checks-failed');
    assert.equal(result.outcome.promptNotSent, true);
    assert.equal(result.outcome.details?.['startFailure'], 'no-answer');
    assert.match(result.outcome.summary, /did not answer get_commands within 0\.4s; .* was still running at the deadline/);
    assert.doesNotMatch(pi.sent(), /"type":"prompt"/, 'a prompt entry no longer goes on after a silent start');
    assert.equal((await pi.adapter.reconcile('session-fixture', input.evidenceDir)).kind, 'checks-failed');
  });

  it('tells "answered without the skill" apart', async () => {
    const stderr = 'Error: Failed to load extension "btw/index.ts": requires Pi 1.0.0 or newer; running Pi is 0.99.2.';
    const pi = stubPi({ kind: 'no-skill', stderr });
    const result = await pi.adapter.dispatch(pi.input('review-pr'));
    assert.equal(result.outcome.kind, 'checks-failed');
    assert.equal(result.outcome.details?.['startFailure'], 'answered-without-skill');
    assert.match(result.outcome.summary, /answered get_commands without "skill:review-pr"/);
    assert.ok(result.outcome.summary.includes(stderr), 'with what Pi wrote about it, word for word');
  });

  it('ends a Pi that exits after the prompt was sent, before acknowledging it, final on equal proof', { timeout: 5_000 }, async () => {
    const pi = stubPi({ kind: 'exit-after-prompt', stderr: 'Error: provider connection reset' });
    const input = pi.input('prompt');
    const startedAt = Date.now();
    const result = await pi.adapter.dispatch(input);
    assert.ok(Date.now() - startedAt < 2_000);
    assert.equal(result.outcome.kind, 'checks-failed');
    assert.notEqual(result.outcome.promptNotSent, true);
    assert.match(result.outcome.summary, /exited \(exit code 1\) before acknowledging it: Error: provider connection reset/);
    assert.equal((await pi.adapter.reconcile('session-fixture', input.evidenceDir)).kind, 'checks-failed');
  });
});

describe('a Pi that dies says why, whenever it dies', () => {
  const CAUSE = 'Error: provider connection reset';

  it('after acknowledging the prompt', { timeout: 5_000 }, async () => {
    const pi = stubPi({ kind: 'exit-after-ack', stderr: CAUSE });
    const { outcome } = await pi.adapter.dispatch(pi.input('prompt'));
    assert.equal(outcome.kind, 'checks-failed');
    assert.equal(outcome.summary, `Pi exited (exit code 1) without reporting \`agent_settled\`: ${CAUSE}`);
    assert.equal(outcome.details?.['stderr'], CAUSE);
  });

  for (const settles of [true, false]) {
    it(`before answering get_state, without waiting out the state deadline (${settles ? 'settled' : 'not settled'})`, { timeout: 10_000 }, async () => {
      const pi = stubPi({ kind: 'exit-on-state', stderr: CAUSE, settles }, { stateMs: 8_000 });
      const startedAt = Date.now();
      const { outcome } = await pi.adapter.dispatch({ ...pi.input('prompt'), timeoutMs: 300 });
      const elapsed = Date.now() - startedAt;
      assert.ok(elapsed < 4_000, `returned after ${elapsed}ms`);
      assert.equal(outcome.kind, settles ? 'completed' : 'checks-failed');
      assert.ok(outcome.summary.includes(`exited (exit code 1)`) && outcome.summary.endsWith(CAUSE), outcome.summary);
    });
  }

  for (const kind of ['exit-noisy', 'exit-late-words'] as const) {
    it(`at startup, ${kind === 'exit-noisy' ? 'between more warnings than are kept' : 'through a process it left in its group'}, on dispatch and on readiness`, { timeout: 10_000 }, async () => {
      const pi = stubPi({ kind, stderr: EXTENSION });
      const { outcome } = await pi.adapter.dispatch(pi.input('prompt'));
      assert.ok(outcome.summary.includes(EXTENSION), outcome.summary);
      const notReady = await pi.adapter.checkReadiness('prompt');
      assert.ok(notReady?.summary.includes(EXTENSION), notReady?.summary);
      assert.equal(processGroupAbsent(pi.lastPid()), true);
    });
  }
});

// docs/adr/20261221-unacknowledged-pi-run-ends-final-on-equal-proof.md
describe('the stop proof of an unacknowledged run equals the success path\'s', () => {
  const log = (dir: string): string[] => readFileSync(join(dir, 'pi-rpc-events.jsonl'), 'utf8').trim().split('\n')
    .map((l) => JSON.parse(l) as { type: string; phase?: string }).map((e) => (e.phase ? `${e.type}:${e.phase}` : e.type));

  for (const acknowledges of [true, false]) {
    it(`proves group absence, drained pipes and retained evidence, and not an escaped process (${acknowledges ? 'acknowledged' : 'unacknowledged'})`, { timeout: 15_000 }, async () => {
      const pi = stubPi({ kind: 'escapes', acknowledges }, acknowledges ? {} : { promptAckMs: 500 });
      const input = pi.input('prompt');
      const result = await pi.adapter.dispatch(input);
      try {
        assert.equal(result.outcome.kind, acknowledges ? 'completed' : 'checks-failed');
        assert.equal(processGroupAbsent(pi.lastPid()), true, 'the process group is absent');
        assert.deepEqual(log(input.evidenceDir).slice(-2), [
          'agentsys_phase:streams-closed',
          acknowledges ? 'agentsys_local_process_stopped' : 'agentsys_unacknowledged_process_stopped',
        ], 'both pipes drained, then the marker is the last evidence written');
        // What the escaped-descendant caution is about: a process that left the group
        // outlives the proof on both paths alike.
        assert.equal(processGroupAbsent(pi.escapedPid()), false, 'the escaped process still runs');
      } finally { process.kill(-pi.escapedPid(), 'SIGKILL'); }
    });
  }

  it('keeps an unacknowledged run uncertain when its stop cannot be confirmed', { timeout: 10_000 }, async () => {
    const pi = stubPi({ kind: 'mute-prompt' }, { promptAckMs: 300 }, 200);
    const input = pi.input('prompt');
    const allowSigkill = withoutSigkill();
    try {
      await assert.rejects(pi.adapter.dispatch(input), (err: unknown) => err instanceof PiTeardownError && !err.localProcessStopped);
    } finally {
      allowSigkill();
      process.kill(-pi.lastPid(), 'SIGKILL');
    }
    const outcome = await pi.adapter.reconcile('session-fixture', input.evidenceDir);
    assert.equal(outcome.kind, 'remote-uncertain');
    assert.match(outcome.nextAction, /resolve-pi/);
  });
});

describe('Pi readiness starts Pi and asks what it offers', () => {
  it('reports a Pi that cannot start, with the cause, and ready once it is repaired', { timeout: 5_000 }, async () => {
    const pi = stubPi({ kind: 'exit-at-start', stderr: EXTENSION, code: 1 });
    const broken = await pi.adapter.checkReadiness('review-pr');
    assert.equal(broken?.kind, 'setup-blocked');
    assert.ok(broken.summary.includes(EXTENSION), broken.summary);
    assert.equal(broken.details?.['startFailure'], 'exited-at-startup');
    assert.match(broken.nextAction, /--no-session/);
    pi.setBehaviour({ kind: 'healthy' });
    assert.equal(await pi.adapter.checkReadiness('review-pr'), undefined);
    assert.doesNotMatch(pi.sent(), /"type":"prompt"/, 'readiness never sends a prompt');
    for (const args of pi.startArgs()) assert.ok(args.includes('--no-session'));
  });

  it('leaves no Pi behind, even one that ignores the first stop signal', { timeout: 10_000 }, async () => {
    // Long enough for the stub to have started and refused the signal on a loaded machine.
    const pi = stubPi({ kind: 'silent', ignoresTerm: true }, { commandsMs: 2_000 });
    assert.equal((await pi.adapter.checkReadiness('prompt'))?.details?.['startFailure'], 'no-answer');
    assert.equal(processGroupAbsent(pi.lastPid()), true);
  });

  it('reports a registered-skill gap and a silent Pi as not ready', { timeout: 5_000 }, async () => {
    assert.equal((await stubPi({ kind: 'no-skill' }).adapter.checkReadiness('skill'))?.details?.['startFailure'], 'answered-without-skill');
    assert.equal(await stubPi({ kind: 'no-skill' }).adapter.checkReadiness('prompt'), undefined, 'a prompt entry needs no skill');
    assert.equal((await stubPi({ kind: 'silent' }, { commandsMs: 400 }).adapter.checkReadiness('prompt'))?.details?.['startFailure'], 'no-answer');
  });
});
