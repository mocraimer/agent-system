import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, it } from 'node:test';
import { CLAUDE_WEB_CAPABILITIES, ClaudeWebAdapter, parseUsageReport } from './claude-web.js';

/**
 * The verbatim report from a real `/usage` call on 2026-09-08, kept as a fixture
 * so the parser is tested against the vendor's actual wording rather than a
 * paraphrase of it that would keep passing after the wording changed.
 */
const REAL_REPORT = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '__fixtures__', 'claude-usage-report.txt'),
  'utf8',
);

/** When the 2026-12 report was read. The reset text carries no year, so parsing needs it. */
const OBSERVED = '2026-12-21T17:00:00Z';

describe('parsing a real /usage report', () => {
  const { windows } = parseUsageReport(REAL_REPORT, '2026-09-08T18:00:00Z');

  it('finds the account-wide five-hour window', () => {
    const w = windows.find((x) => x.kind === 'five-hour');
    assert.equal(w?.usedPercent, 19);
    assert.equal(w?.vendorLabel, 'Current session');
    assert.match(w?.resetsAt ?? '', /Sep 9/);
  });

  it('finds the account-wide weekly window', () => {
    const w = windows.find((x) => x.kind === 'weekly');
    assert.equal(w?.usedPercent, 27);
    assert.equal(w?.vendorLabel, 'Current week (all models)');
  });

  it('does not treat a model-specific weekly bucket as the account weekly one', () => {
    const weekly = windows.filter((x) => x.kind === 'weekly');
    assert.equal(weekly.length, 1, 'only "all models" is the account weekly limit');
    const fable = windows.find((x) => x.vendorLabel.includes('Fable'));
    assert.equal(fable?.usedPercent, 38);
    assert.equal(fable?.kind, 'other', 'a per-model limit is its own bucket');
  });

  it('stops before the local-attribution breakdown', () => {
    // Those lines carry percentages too ("63% of your usage was at >150k context")
    // but are explicitly local-machine attribution, not account allowance.
    assert.ok(REAL_REPORT.includes("What's contributing"), 'fixture still has the section');
    assert.equal(windows.length, 3, 'only the three window lines are read');
  });

  it('reports nothing rather than guessing when the report is empty', () => {
    for (const report of ['', 'some unrelated text']) {
      assert.deepEqual(parseUsageReport(report, OBSERVED), { windows: [], unrecognized: [] });
    }
  });
});

/**
 * The verbatim window lines of a real `/usage` call on 2026-12-21. Around 2026-12-12 the
 * vendor added a middle segment ("43m of 5h", "day 4 of 7") between `used` and `resets`;
 * the old pattern dropped both account-wide lines, and admission refused every run.
 */
const DECEMBER_REPORT = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '__fixtures__', 'claude-usage-report-2026-12.txt'),
  'utf8',
);

describe('parsing the /usage report with middle segments (2026-12)', () => {
  const { windows, unrecognized } = parseUsageReport(DECEMBER_REPORT, OBSERVED);

  it('reads the session line as the five-hour window, past the elapsed-time segment', () => {
    assert.deepEqual(windows.find((w) => w.kind === 'five-hour'), {
      kind: 'five-hour', usedPercent: 20, vendorLabel: 'Current session',
      resetsAt: 'Dec 21, 11:30pm (Asia/Jerusalem)',
    });
  });

  it('reads the all-models week as the weekly window, past the day segment', () => {
    assert.deepEqual(windows.find((w) => w.kind === 'weekly'), {
      kind: 'weekly', usedPercent: 9, vendorLabel: 'Current week (all models)',
      resetsAt: 'Dec 25, 8:59am (Asia/Jerusalem)',
    });
  });

  it('keeps a model-specific week as its own bucket', () => {
    assert.deepEqual(windows.find((w) => w.vendorLabel === 'Current week (Fable)'), {
      kind: 'other', usedPercent: 11, vendorLabel: 'Current week (Fable)',
      resetsAt: 'Dec 25, 8:59am (Asia/Jerusalem)',
    });
    assert.equal(windows.length, 3);
    assert.deepEqual(unrecognized, []);
  });
});

describe('the generated /usage line forms', () => {
  // Each window line is built from its parts, so a form the table names is read the same
  // way whatever segments sit between `used` and `resets`.
  const LABELS = [
    { label: 'Current session', kind: 'five-hour' },
    { label: 'Current week (all models)', kind: 'weekly' },
    { label: 'Current week (Sonnet)', kind: 'other' },
  ] as const;
  const MIDDLES = [[], ['43m of 5h'], ['day 4 of 7', '2 sessions']];
  const RESETS = [undefined, 'Dec 21, 11:30pm (Asia/Jerusalem)', 'Dec 21, 11:30pm'];

  for (const { label, kind } of LABELS) {
    for (const middle of MIDDLES) {
      for (const resets of RESETS) {
        const line = [`${label}: 37% used`, ...middle, ...(resets ? [`resets ${resets}`] : [])].join(' · ');
        it(`reads "${line}"`, () => {
          const { windows, unrecognized } = parseUsageReport(line, OBSERVED);
          // Without a zone the reset is no instant, so the line is named; its percentage still counts.
          assert.deepEqual(unrecognized, resets && !resets.includes('(') ? [line] : []);
          assert.deepEqual(windows, [{
            kind, usedPercent: 37, vendorLabel: label, ...(resets ? { resetsAt: resets } : {}),
          }]);
        });
      }
    }
  }

  it('reads the old fixture exactly as before', () => {
    const { windows, unrecognized } = parseUsageReport(REAL_REPORT, '2026-09-08T18:00:00Z');
    assert.deepEqual(unrecognized, []);
    assert.deepEqual(windows.map((w) => [w.kind, w.usedPercent, w.resetsAt]), [
      ['five-hour', 19, 'Sep 9, 1:09am (Europe/Athens)'],
      ['weekly', 27, 'Sep 11, 1:59am (Europe/Athens)'],
      ['other', 38, 'Sep 11, 1:59am (Europe/Athens)'],
    ]);
  });

  it('names a window line it could not read instead of dropping it silently', () => {
    const report = 'Current session: twenty percent used · resets soon\nCurrent week (all models): 9% used';
    const { windows, unrecognized } = parseUsageReport(report, OBSERVED);
    assert.deepEqual(windows.map((w) => w.kind), ['weekly']);
    assert.deepEqual(unrecognized, ['Current session: twenty percent used · resets soon']);
  });

  it('reads nothing below the local-attribution header', () => {
    const report = `${DECEMBER_REPORT}\nCurrent session: 99% used\nCurrent mix: mostly Explore`;
    assert.deepEqual(parseUsageReport(report, OBSERVED), parseUsageReport(DECEMBER_REPORT, OBSERVED));
  });

  it('names a line whose reset is not an instant, and keeps its percentage and whole reset text', () => {
    const line = 'Current session: 20% used · 43m of 5h · resets Dec 21 · 11:30pm (Asia/Jerusalem)';
    assert.deepEqual(parseUsageReport(line, OBSERVED), {
      windows: [{
        kind: 'five-hour', usedPercent: 20, vendorLabel: 'Current session',
        resetsAt: 'Dec 21 · 11:30pm (Asia/Jerusalem)',
      }],
      unrecognized: [line],
    });
  });

  it('reads a reset followed by another segment', () => {
    const { windows, unrecognized } = parseUsageReport(
      'Current session: 20% used · resets 11:30pm (Asia/Jerusalem) · 43m of 5h', OBSERVED,
    );
    assert.equal(windows[0]?.resetsAt, '11:30pm (Asia/Jerusalem)');
    assert.deepEqual(unrecognized, []);
  });

  it('drops control and invisible characters from an unread line', () => {
    const report = 'Current session: \u001b[31mtwenty\u0007\u202e\u200b percent\r\n';
    assert.deepEqual(parseUsageReport(report, OBSERVED).unrecognized, ['Current session: [31mtwenty percent']);
  });

  it('bounds an unread line and how many are kept, saying what it left out', () => {
    const long = `Current session: ${'x'.repeat(5000)}`;
    const { unrecognized } = parseUsageReport(Array.from({ length: 40 }, () => long).join('\n'), OBSERVED);
    assert.equal(unrecognized.length, 6);
    assert.equal(unrecognized[0], `${long.slice(0, 200)}… (cut)`);
    assert.equal(unrecognized[5], '… and 35 more unread line(s)');
  });
});

describe('a reading that carries an unread window line', () => {
  it('keeps the line on the stored reading', async () => {
    const report = 'Current session: 20% used, 43m of 5h\nCurrent week (all models): 9% used · resets Dec 25, 8:59am (Asia/Jerusalem)';
    const adapter = new ClaudeWebAdapter(fakeClaude(JSON.stringify({ result: report })), 'session_01HWA4');
    const result = await adapter.readUsage();
    assert.equal(result.ok, true);
    assert.deepEqual(result.ok && result.reading.unrecognizedLines, ['Current session: 20% used, 43m of 5h']);
  });

  it('names the lines when no window was read at all', async () => {
    const report = 'Current session: 20% used, 43m of 5h';
    const adapter = new ClaudeWebAdapter(fakeClaude(JSON.stringify({ result: report })), 'session_01HWA4');
    const result = await adapter.readUsage();
    assert.equal(result.ok, false);
    assert.match(!result.ok ? result.unavailable.reason : '', /Current session: 20% used, 43m of 5h/);
    assert.match(!result.ok ? result.unavailable.operatorAction : '', /usage parser/);
  });
});

describe('a `claude` read that prints nothing', () => {
  const report = JSON.stringify({ result: 'Current session: 20% used · resets Dec 21, 11:30pm (Asia/Jerusalem)' });

  it('is asked once more', async () => {
    const result = await new ClaudeWebAdapter(fakeClaude(report, 0, 1)).readUsage();
    assert.equal(result.ok && result.reading.windows[0]?.usedPercent, 20);
  });

  it('is asked once more for the account too', async () => {
    const adapter = new ClaudeWebAdapter(fakeClaude(JSON.stringify({ orgId: 'org-1' }), 0, 1));
    assert.equal((await adapter.accountIdentity())?.id, 'org-1');
  });

  it('leaves the usage unknown when the second answer is empty too', async () => {
    const result = await new ClaudeWebAdapter(fakeClaude(report, 0, 2)).readUsage();
    assert.equal(result.ok, false);
    assert.equal(!result.ok && result.unavailable.reason, '"claude -p /usage --output-format json" printed nothing, twice');
  });
});

describe('Claude cloud readiness', () => {
  it('reports a setup blocker when no cloud session is configured', async () => {
    const adapter = new ClaudeWebAdapter('claude');
    const outcome = await adapter.checkReadiness();
    assert.equal(outcome?.kind, 'setup-blocked');
    assert.match(outcome?.summary ?? '', /cannot create one/);
    // Both creation paths were tried against the real CLI and both refused. The
    // message quotes them so an operator does not retry what is already settled.
    assert.match(outcome?.summary ?? '', /requires an interactive terminal/);
    assert.match(outcome?.summary ?? '', /different backends/);
    assert.match(outcome?.nextAction ?? '', /claude --cloud/);
  });
});

const scratch: string[] = [];
after(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}

/** A stand-in `claude` that retains argv and returns a controlled CLI response. */
function fakeClaude(stdout: string, code = 0, emptyAnswers = 0): string {
  const bin = join(tempDir('claude-web-test-'), 'claude');
  writeFileSync(bin, [
    '#!/usr/bin/env node',
    "const { appendFileSync, readFileSync } = require('node:fs');",
    'const args = process.argv.slice(2);',
    `appendFileSync(${JSON.stringify(`${bin}.argv.jsonl`)}, JSON.stringify(args) + '\\n');`,
    // The first answers to each command are empty.
    `const asked = readFileSync(${JSON.stringify(`${bin}.argv.jsonl`)}, 'utf8').split('\\n').filter((l) => l === JSON.stringify(args)).length;`,
    `if (asked <= ${emptyAnswers}) process.exit(0);`,
    `process.stdout.write(${JSON.stringify(stdout)});`,
    `process.exit(args[0] === 'auth' ? 0 : ${code});`,
  ].join('\n'), 'utf8');
  chmodSync(bin, 0o755);
  return bin;
}

function dispatchInput(evidenceDir: string) {
  return {
    taskId: 't-1',
    runId: 'run_1',
    task: 'do the bounded thing',
    repoPath: process.cwd(),
    settings: { model: 'opus', effort: 'high' },
    evidenceDir,
  };
}

describe('attaching to a cloud session', () => {
  // The real acknowledgement, verbatim from `claude --cloud <id> -p ... --output-format json`
  // on 2026-09-09. It carries no `result`, because the run continues on the vendor's side.
  const ACK = '{"ok":true,"session_id":"session_01HWA4","url":"https://claude.ai/code/session_01HWA4?from=cli&m=0"}';

  it('does not report a completed run when the prompt was only accepted', async () => {
    const evidenceDir = tempDir('claude-web-evidence-');
    const adapter = new ClaudeWebAdapter(fakeClaude(ACK), 'session_01HWA4');

    const result = await adapter.dispatch(dispatchInput(evidenceDir));

    assert.equal(result.outcome.kind, 'remote-uncertain');
    assert.notEqual(result.outcome.kind, 'completed');
    assert.equal(result.skill?.continuation, 'running');
    assert.equal(result.sessionId, 'session_01HWA4');
  });

  it('points at the session and warns against a second attempt', async () => {
    const evidenceDir = tempDir('claude-web-evidence-');
    const adapter = new ClaudeWebAdapter(fakeClaude(ACK), 'session_01HWA4');

    const result = await adapter.dispatch(dispatchInput(evidenceDir));

    assert.match(result.outcome.nextAction, /claude\.ai\/code/);
    assert.match(result.outcome.nextAction, /Do not dispatch this task again/);
  });

  it('retains the acknowledgement it actually received', async () => {
    const evidenceDir = tempDir('claude-web-evidence-');
    const adapter = new ClaudeWebAdapter(fakeClaude(ACK), 'session_01HWA4');

    const result = await adapter.dispatch(dispatchInput(evidenceDir));

    const kept = result.artifacts?.['acknowledgement'];
    assert.ok(kept, 'the acknowledgement is the only evidence this run produced');
    assert.equal(JSON.parse(readFileSync(kept, 'utf8')).session_id, 'session_01HWA4');
  });

  // Holds the decision in docs/adr/20261015-unconfirmed-run-settings-are-unknown.md.
  it('records the effective model and effort as unknown, not as what was asked for', async () => {
    // The acknowledgement reports nothing about what the vendor session ran with,
    // so echoing "opus"/"high" back would dress a request up as a confirmation.
    const evidenceDir = tempDir('claude-web-evidence-');
    const adapter = new ClaudeWebAdapter(fakeClaude(ACK), 'session_01HWA4');

    const result = await adapter.dispatch(dispatchInput(evidenceDir));

    assert.equal(result.settings.resolved.model, 'opus');
    assert.equal(result.settings.observed.model, 'unknown');
    assert.equal(result.settings.observed.effort, 'unknown');
  });

  it('still completes a response that does carry a result', async () => {
    // Guards the branch above: it must key on the missing result, not report
    // every cloud dispatch as outstanding regardless of what came back.
    const evidenceDir = tempDir('claude-web-evidence-');
    const withResult = '{"session_id":"session_01HWA4","is_error":false,"result":"all done"}';
    const adapter = new ClaudeWebAdapter(fakeClaude(withResult), 'session_01HWA4');

    const result = await adapter.dispatch(dispatchInput(evidenceDir));

    assert.equal(result.outcome.kind, 'completed');
    assert.equal(result.skill?.continuation, 'completed');
  });
});

describe('cloud model migration at the subprocess boundary', () => {
  const ACK = JSON.stringify({ ok: true, session_id: 'session-test' });

  for (const [label, settings, approvedTier, model, effort] of [
    ['future default', {}, undefined, 'claude-opus-5-6', 'high'],
    ['explicit old request', { model: 'claude-opus-5', effort: 'medium' }, undefined, 'claude-opus-5', 'medium'],
    ['explicit alias request', { model: 'opus', effort: 'high' }, undefined, 'opus', 'high'],
    ['old approval', {}, { model: 'claude-opus-5', effort: 'medium' }, 'claude-opus-5', 'medium'],
    ['alias approval', {}, { model: 'opus', effort: 'high' }, 'opus', 'high'],
    ['other family', { model: 'claude-fable-5-1', effort: 'xhigh' }, undefined, 'claude-fable-5-1', 'xhigh'],
  ] as const) {
    it(`sends ${label} unchanged and leaves acknowledgement settings unknown`, async () => {
      const bin = fakeClaude(ACK);
      const adapter = new ClaudeWebAdapter(bin, 'session-test');
      const result = await adapter.dispatch({ ...dispatchInput(tempDir('cloud-tier-')), settings, ...(approvedTier ? { approvedTier } : {}) });
      const calls = readFileSync(`${bin}.argv.jsonl`, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string[]);
      const dispatches = calls.filter((args) => args.includes('-p'));
      assert.equal(dispatches.length, 1);
      const args = dispatches[0]!;
      assert.equal(args[args.indexOf('--model') + 1], model);
      assert.equal(args[args.indexOf('--effort') + 1], effort);
      assert.equal(args.includes('--fallback-model'), false);
      assert.deepEqual(result.settings.resolved, { model, effort });
      assert.deepEqual(result.settings.observed, { model: 'unknown', effort: 'unknown' });
      assert.equal(result.outcome.kind, 'remote-uncertain');
    });
  }

  for (const [label, response, outcome] of [
    ['refusal', { is_error: false, result: 'Cannot help.', stop_reason: 'refusal' }, 'checks-failed'],
    ['unsupported model', { is_error: true, errors: ['Model claude-opus-5-6 is unavailable.'] }, 'checks-failed'],
    ['rejected acknowledgement', { ok: false }, 'checks-failed'],
    ['unknown acknowledgement', {}, 'remote-uncertain'],
    ['non-string result', { result: { text: 'not a result string' } }, 'remote-uncertain'],
  ] as const) {
    it(`does not claim accepted or completed work for ${label}`, async () => {
      const adapter = new ClaudeWebAdapter(fakeClaude(JSON.stringify(response)), 'session-test');
      const result = await adapter.dispatch({ ...dispatchInput(tempDir('cloud-failure-')), settings: {} });
      assert.equal(result.outcome.kind, outcome);
      assert.doesNotMatch(result.outcome.summary, /accepted the prompt|session completed/);
      assert.notEqual(result.skill?.continuation, 'completed');
      assert.deepEqual(result.settings.observed, { model: 'unknown', effort: 'unknown' });
      assert.ok(result.outcome.nextAction);
      assert.ok(result.artifacts, 'the response remains available for inspection');
    });
  }

  it('retains uncertainty on a failed command without retrying or confirming a model', async () => {
    const bin = fakeClaude('Model claude-opus-5-6 unavailable', 1);
    const adapter = new ClaudeWebAdapter(bin, 'session-test');
    const result = await adapter.dispatch({ ...dispatchInput(tempDir('cloud-exit-')), settings: {} });
    assert.equal(result.outcome.kind, 'remote-uncertain');
    assert.match(result.outcome.nextAction, /Reconcile/);
    assert.deepEqual(result.settings.observed, { model: 'unknown', effort: 'unknown' });
    assert.equal(readFileSync(`${bin}.argv.jsonl`, 'utf8').trim().split('\n').length, 2, 'auth plus one dispatch');
  });

  it('never confirms modelUsage from a cloud response, including auxiliary models', async () => {
    const adapter = new ClaudeWebAdapter(fakeClaude(JSON.stringify({
      result: 'Done.', is_error: false, modelUsage: { 'claude-haiku-4-5': {}, 'claude-opus-5-6': {} },
    })), 'session-test');
    const result = await adapter.dispatch({ ...dispatchInput(tempDir('cloud-usage-')), settings: {} });
    assert.equal(result.outcome.kind, 'completed');
    assert.deepEqual(result.settings.observed, { model: 'unknown', effort: 'unknown' });
  });
});

describe('declared capabilities', () => {
  it('shares no subscription with the Codex-backed runtimes', () => {
    assert.equal(CLAUDE_WEB_CAPABILITIES.subscriptionId, 'claude-max');
  });

  it('reports no effective settings, because a cloud attach never returns any', () => {
    assert.equal(CLAUDE_WEB_CAPABILITIES.reportsEffectiveSettings, false);
  });

  it('accepts model and effort, because this runtime really does', () => {
    assert.equal(CLAUDE_WEB_CAPABILITIES.supportsModelSelection, true);
    assert.equal(CLAUDE_WEB_CAPABILITIES.supportsEffortSelection, true);
    assert.deepEqual(CLAUDE_WEB_CAPABILITIES.effortLevels, ['low', 'medium', 'high', 'xhigh', 'max']);
  });
});

describe('naming the account a reading came from', () => {
  // Verbatim shape of `claude auth status`, including the email field that is
  // deliberately not read into the record.
  const AUTH = JSON.stringify({
    loggedIn: true,
    authMethod: 'claude.ai',
    email: 'someone@example.com',
    orgId: '0f1e2d3c-4b5a-4c6d-8e7f-90a1b2c3d4e5',
    orgName: "someone@example.com's Organization",
    subscriptionType: 'max',
  });

  it('reports the organisation and plan', async () => {
    const adapter = new ClaudeWebAdapter(fakeClaude(AUTH), 'session_01HWA4');
    const account = await adapter.accountIdentity();
    assert.equal(account?.id, '0f1e2d3c-4b5a-4c6d-8e7f-90a1b2c3d4e5');
    assert.equal(account?.plan, 'max');
    assert.equal(account?.source, 'claude auth status');
  });

  it('keeps the email address out of the record', async () => {
    // The organisation id answers "is this the account the runs spend from?".
    // An address would be personal data the record has no use for.
    const adapter = new ClaudeWebAdapter(fakeClaude(AUTH), 'session_01HWA4');
    const account = await adapter.accountIdentity();
    assert.ok(!JSON.stringify(account).includes('@'), 'no address reaches the record');
  });

  it('reports nothing rather than guessing when the account is not named', async () => {
    const adapter = new ClaudeWebAdapter(fakeClaude('{"loggedIn":false}'), 'session_01HWA4');
    assert.equal(await adapter.accountIdentity(), undefined);
  });

  it('does not fail a good usage reading because the account could not be named', async () => {
    // `/usage` succeeded; not knowing the account is a gap in the evidence, not a
    // reason to report the allowance as unreadable.
    const report = 'Current session: 18% used\nCurrent week (all models): 42% used';
    const adapter = new ClaudeWebAdapter(
      fakeClaude(JSON.stringify({ result: report })),
      'session_01HWA4',
    );
    const result = await adapter.readUsage();
    assert.equal(result.ok, true);
    assert.equal(result.ok && result.reading.account, undefined);
    assert.equal(result.ok && result.reading.windows.length, 2);
  });
});

describe('the tier an approval bound the run to', () => {
  const ACK = '{"ok":true,"session_id":"session_01HWA4","url":"https://claude.ai/code/session_01HWA4?from=cli&m=0"}';

  it('is resolved and sent, and still observed as unknown', async () => {
    const evidenceDir = tempDir('claude-web-evidence-');
    const adapter = new ClaudeWebAdapter(fakeClaude(ACK), 'session_01HWA4');

    const result = await adapter.dispatch({
      ...dispatchInput(evidenceDir),
      settings: {},
      approvedTier: { model: 'sonnet', effort: 'xhigh' },
    });

    assert.deepEqual(result.settings.resolved, { model: 'sonnet', effort: 'xhigh' });
    // Sent, never confirmed: this runtime reports nothing back about what it ran.
    assert.deepEqual(result.settings.observed, { model: 'unknown', effort: 'unknown' });
    assert.deepEqual(result.settings.requested, { model: 'vendor-default', effort: 'vendor-default' });
  });
});
