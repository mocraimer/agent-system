import { execFile } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Outcome } from '../core/outcome.js';
import type { SettingsSnapshot, SkillEvidence } from '../core/run.js';
import type { AccountIdentity, UsageReading, UsageResult, UsageWindow } from '../core/usage.js';
import { maxLockedOperationMs } from '../core/store.js';
import { classifyWindow, quoteUnread, resetInstant } from '../core/usage.js';
import type {
  DispatchInput, DispatchResult, RuntimeAdapter, RuntimeCapabilities,
} from './types.js';
import { resolveSettings, snapshot } from './types.js';

const run = promisify(execFile);

/**
 * Run a `claude` command that only reads and answers in JSON, and ask once more if it prints nothing.
 *
 * Both `auth status` and `/usage` have exited 0 with no output, and answered normally a moment later.
 * The cause is not known, so a second empty answer is an error the caller reports.
 */
export async function readClaudeJson(
  bin: string, args: readonly string[], options: { timeout: number; maxBuffer?: number },
): Promise<unknown> {
  for (let asked = 1; asked <= 2; asked++) {
    const { stdout } = await run(bin, args, options);
    if (stdout.trim() !== '') return JSON.parse(stdout);
  }
  throw new Error(`"claude ${args.join(' ')}" printed nothing, twice`);
}

/** Claude Code resolves plugin skills by plugin-qualified name. */
const SKILL_COMMAND = '/manifest-dev:auto';
const REVIEW_PR_COMMAND = '/manifest-dev-tools:review-pr';

export const CLAUDE_WEB_CAPABILITIES: RuntimeCapabilities = {
  runtime: 'claude-web',
  subscriptionId: 'claude-max',
  supportsModelSelection: true,
  supportsEffortSelection: true,
  effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
  // `--cloud <session_id>` returns an acknowledgement, never a result, so the
  // effective model and effort the vendor session ran with are never reported
  // back. Claiming otherwise would let a run record echo the request as though
  // the vendor had confirmed it.
  reportsEffectiveSettings: false,
  acceptsCallerSessionId: true,
  skillInvocationForm: `${SKILL_COMMAND} <task> or ${REVIEW_PR_COMMAND} <task>`,
};

/**
 * A window line as `/usage` prints it: a label, a percentage, then any number of
 * `·`-separated segments, e.g. "Current session: 20% used · 43m of 5h · resets Dec 21, 11:30pm".
 * Only a `resets …` segment is read; the others (elapsed time, day of the week) are
 * informational, and new ones must not make the window unreadable.
 */
const USAGE_LINE = /^(Current session|Current week \(all models\)|Current week \(([^)]+)\)):\s*(\d+)%\s*used((?:\s*·[^·]*)*)$/;

export class ClaudeWebAdapter implements RuntimeAdapter {
  readonly capabilities = CLAUDE_WEB_CAPABILITIES;

  constructor(
    private readonly bin = 'claude',
    /** Set once the operator has created a cloud session; see checkReadiness. */
    private readonly cloudSessionId?: string,
  ) {}

  /**
   * Read plan usage through `/usage`.
   *
   * This is a local read: it reports zero turns and zero cost, so polling it
   * before every dispatch does not itself consume the allowance being measured.
   */
  async readUsage(): Promise<UsageResult> {
    const attemptedAt = new Date().toISOString();
    try {
      // Both reads are local and cost nothing. Read them concurrently before
      // admission takes its synchronous reservation lock.
      const [usage, account] = await Promise.all([
        readClaudeJson(this.bin, ['-p', '/usage', '--output-format', 'json'], {
          maxBuffer: 8 * 1024 * 1024,
          // Preserve the bounded usage-read timeout; no disk lock spans this call.
          timeout: maxLockedOperationMs(),
        }),
        this.accountIdentity(),
      ]);
      const parsed = usage as { result?: string };
      const { windows, unrecognized } = parseUsageReport(parsed.result ?? '', attemptedAt);
      if (windows.length === 0) {
        return {
          ok: false,
          unavailable: {
            subscriptionId: this.capabilities.subscriptionId,
            attemptedAt,
            source: 'claude -p /usage',
            reason: 'The usage report carried no recognizable window lines.'
              + (unrecognized.length > 0 ? ` Unrecognized: ${quoteUnread(unrecognized)}.` : ''),
            operatorAction: unrecognized.length > 0
              ? 'Update the usage parser for the quoted wording, then retry.'
              : 'Run `claude -p "/usage"` by hand and check the account is a subscription account.',
          },
        };
      }
      return {
        ok: true,
        reading: {
          subscriptionId: this.capabilities.subscriptionId,
          observedAt: attemptedAt,
          source: 'claude -p /usage --output-format json',
          windows,
          ...(account ? { account } : {}),
          ...(unrecognized.length > 0 ? { unrecognizedLines: unrecognized } : {}),
        },
      };
    } catch (err) {
      return {
        ok: false,
        unavailable: {
          subscriptionId: this.capabilities.subscriptionId,
          attemptedAt,
          source: 'claude -p /usage',
          reason: err instanceof Error ? err.message : String(err),
          operatorAction: 'Check `claude auth status`, then retry.',
        },
      };
    }
  }

  /**
   * Name the account this runtime is signed in as, through `claude auth status`.
   *
   * The point is to let an operator see that the allowance being read is the one
   * the cloud runs will spend. `auth status` also returns an email address; it is
   * deliberately not read, because the organisation id answers the question and an
   * address in a stored record is personal data the record has no use for.
   *
   * Returns undefined rather than throwing: not knowing the account is a gap in
   * the evidence, not a reason to refuse a usage reading that succeeded.
   */
  async accountIdentity(): Promise<AccountIdentity | undefined> {
    try {
      const parsed = await readClaudeJson(this.bin, ['auth', 'status'], { timeout: 60_000 }) as { orgId?: string; subscriptionType?: string };
      if (!parsed.orgId) return undefined;
      return {
        id: parsed.orgId,
        ...(parsed.subscriptionType ? { plan: parsed.subscriptionType } : {}),
        source: 'claude auth status',
      };
    } catch {
      return undefined;
    }
  }

  async checkReadiness(): Promise<Outcome | undefined> {
    if (!this.cloudSessionId) {
      return {
        kind: 'setup-blocked',
        summary:
          'No Claude cloud session is configured. With `--print`, `--cloud` attaches to an existing session by id or URL, and cannot create one: `--cloud <description>` refuses a non-interactive invocation ("--cloud requires an interactive terminal"), and `--cloud <description> --bg` refuses outright ("--bg and --cloud are different backends").',
        nextAction:
          'Create one cloud session from a terminal (`claude --cloud "<description>"`), then record its id or claude.ai/code URL with `agentsys config --claude-cloud-session <id>`.',
      };
    }
    try {
      await run(this.bin, ['auth', 'status'], { timeout: 60_000 });
      return undefined;
    } catch (err) {
      return {
        kind: 'setup-blocked',
        summary: `Claude Code is not authenticated: ${err instanceof Error ? err.message : String(err)}`,
        nextAction: 'Run `claude` once and sign in, then re-run.',
      };
    }
  }

  async dispatch(input: DispatchInput): Promise<DispatchResult> {
    if (input.entry === 'interactive') throw new Error('Legacy adapter cannot execute guarded interactive work.');
    // The approved tier outranks this adapter's own default. It is sent, and it
    // is never confirmed: this runtime reports nothing back, so the snapshot
    // records `unknown` for what actually ran rather than echoing this.
    const resolved = resolveSettings(this.capabilities, input.settings, {
      model: input.approvedTier?.model ?? 'claude-opus-5-6',
      effort: input.approvedTier?.effort ?? 'high',
    });

    const notReady = await this.checkReadiness();
    if (notReady) {
      return {
        outcome: { ...notReady, taskId: input.taskId, runId: input.runId },
        settings: snapshot(this.capabilities, input.settings, resolved),
      };
    }

    mkdirSync(input.evidenceDir, { recursive: true });
    const args = [
      '--cloud', this.cloudSessionId!,
      '-p', input.entry === 'prompt'
        ? input.task
        : `${input.entry === 'review-pr' ? REVIEW_PR_COMMAND : SKILL_COMMAND} ${input.task}`,
      '--output-format', 'json',
      '--model', resolved.model,
      '--effort', resolved.effort,
    ];
    const invocation = `${this.bin} ${args.map(quoteArg).join(' ')}`;
    const transcript = join(input.evidenceDir, 'claude-web-result.json');

    try {
      const { stdout } = await run(this.bin, args, {
        cwd: input.repoPath,
        maxBuffer: 64 * 1024 * 1024,
        timeout: input.timeoutMs ?? 3_600_000,
      });
      writeFileSync(transcript, stdout, 'utf8');
      const parsed = JSON.parse(stdout) as {
        session_id?: string; result?: unknown; is_error?: boolean; ok?: boolean;
        url?: string; stop_reason?: string | null;
      } | null;
      const failed = parsed?.is_error === true || parsed?.ok === false || parsed?.stop_reason === 'refusal';

      // Attaching to a cloud session hands the prompt over and returns
      // `{ok, session_id, url}` — the run itself continues on the vendor's side.
      // Reading that acknowledgement as a finished run is how a dispatch that has
      // produced nothing yet reads as `completed`, with an empty transcript and no
      // manifest. The work is outstanding, and `remote-uncertain` keeps it that way
      // so its reservation is still held against the account.
      if (!failed && typeof parsed?.result !== 'string') {
        if (parsed?.ok === true && parsed.result === undefined) {
          return this.acknowledged(input, resolved, invocation, transcript, parsed.url);
        }
        return {
          outcome: {
            kind: 'remote-uncertain', taskId: input.taskId, runId: input.runId,
            summary: 'Claude cloud returned neither a readable result nor a confirmed acknowledgement.',
            nextAction: `Read the retained response and check https://claude.ai/code/${this.cloudSessionId} before dispatching again.`,
            details: { transcript },
          },
          settings: snapshot(this.capabilities, input.settings, resolved),
          sessionId: this.cloudSessionId!,
          artifacts: { transcript },
        };
      }

      const skill: SkillEvidence = {
        distributionPath: `cloud session ${this.cloudSessionId!}`,
        distributionVersion: 'unknown',
        invocation,
        continuation: failed ? 'interrupted' : 'completed',
      };
      const manifestPath = findManifestPath(typeof parsed?.result === 'string' ? parsed.result : '');
      if (manifestPath) skill.manifestPath = manifestPath;

      return {
        outcome: {
          kind: failed ? 'checks-failed' : 'completed',
          taskId: input.taskId,
          runId: input.runId,
          summary: parsed?.stop_reason === 'refusal'
            ? 'Claude cloud session refused the request.'
            : failed ? 'Claude cloud session reported an error.' : 'Claude cloud session completed.',
          nextAction: failed
            ? 'Read the retained result, then decide whether to repair or re-dispatch.'
            : 'Review the generated manifest and the run evidence.',
          details: { transcript, ...(manifestPath ? { manifestPath } : {}) },
        },
        settings: snapshot(this.capabilities, input.settings, resolved),
        sessionId: parsed?.session_id ?? this.cloudSessionId!,
        skill,
        artifacts: { transcript },
      };
    } catch (err) {
      return {
        outcome: {
          kind: 'remote-uncertain',
          taskId: input.taskId,
          runId: input.runId,
          summary: `Lost contact with the Claude cloud session: ${err instanceof Error ? err.message : String(err)}`,
          nextAction: `Reconcile with \`agentsys reconcile ${this.cloudSessionId}\` before starting another attempt — the remote session may still be running.`,
        },
        settings: snapshot(this.capabilities, input.settings, resolved),
        ...(this.cloudSessionId ? { sessionId: this.cloudSessionId } : {}),
      };
    }
  }

  /**
   * Record a prompt the cloud session accepted but has not answered.
   *
   * The CLI offers no way to collect the answer: `--output-format stream-json` is
   * refused for `--cloud`, and `claude agents` lists only local background
   * sessions. So the honest record is an outstanding run pointing at the session,
   * not a completed one pointing at an acknowledgement.
   */
  private acknowledged(
    input: DispatchInput,
    resolved: SettingsSnapshot['resolved'],
    invocation: string,
    transcript: string,
    url?: string,
  ): DispatchResult {
    const session = this.cloudSessionId!;
    return {
      outcome: {
        kind: 'remote-uncertain',
        taskId: input.taskId,
        runId: input.runId,
        summary:
          `Claude cloud session ${session} accepted the prompt and is running it. ` +
          'Attaching to a cloud session returns an acknowledgement, not a result, so this run has no outcome yet.',
        nextAction:
          `Read the session at ${url ?? `https://claude.ai/code/${session}`} to see what it did, then record the result. ` +
          `Do not dispatch this task again first: \`agentsys reconcile ${session} --runtime claude-web\` reports what is known.`,
        details: { transcript, ...(url ? { sessionUrl: url } : {}) },
      },
      settings: snapshot(this.capabilities, input.settings, resolved),
      sessionId: session,
      skill: {
        // The skill loads inside the vendor's cloud environment, not from this
        // machine's plugin cache. Naming a local path and a version here would
        // assert a distribution this run never touched.
        distributionPath: `cloud session ${session}`,
        distributionVersion: 'unknown',
        invocation,
        continuation: 'running',
      },
      artifacts: { acknowledgement: transcript },
    };
  }

  async reconcile(sessionId: string): Promise<Outcome> {
    try {
      const { stdout } = await run(this.bin, ['agents', '--json', '--all'], { timeout: 60_000 });
      const agents = JSON.parse(stdout) as Array<{ id?: string; status?: string }>;
      const found = agents.find((a) => a.id === sessionId);
      if (!found) {
        // Expected for a cloud session: `claude agents` lists local background and
        // interactive sessions, and cloud sessions are a different backend. Saying
        // "not listed" without saying that would send an operator looking for a
        // local session that was never supposed to be there.
        return {
          kind: 'remote-uncertain',
          summary:
            `Session ${sessionId} is not listed by \`claude agents\`, which reports local sessions only. ` +
            'No CLI command reports the state of a cloud session.',
          nextAction:
            `Open https://claude.ai/code/${sessionId} to see whether it is still running. Do not start a second attempt until its state is known.`,
        };
      }
      return {
        kind: found.status === 'completed' ? 'completed' : 'remote-uncertain',
        summary: `Session ${sessionId} reports status "${found.status ?? 'unknown'}".`,
        nextAction:
          found.status === 'completed'
            ? 'Fetch its result and continue.'
            : 'Wait for it to settle, or stop it explicitly with `claude stop`.',
      };
    } catch (err) {
      return {
        kind: 'remote-uncertain',
        summary: `Could not list Claude sessions: ${err instanceof Error ? err.message : String(err)}`,
        nextAction: 'Check the session at claude.ai/code before dispatching again.',
      };
    }
  }
}

/** What a `/usage` report said: the windows read, and the lines opening `Current ` that could not be fully read. */
export interface UsageReport {
  windows: UsageWindow[];
  unrecognized: NonNullable<UsageReading['unrecognizedLines']>;
}

const MAX_UNREAD_CHARS = 200;
const MAX_UNREAD_LINES = 5;

/** Cut by code point, so a cut never leaves half a character. */
function cut(text: string): string {
  const chars = [...text];
  return chars.length > MAX_UNREAD_CHARS ? `${chars.slice(0, MAX_UNREAD_CHARS).join('')}… (cut)` : text;
}

/**
 * Parse the account-wide window lines from a `/usage` report.
 *
 * Only the leading window lines are account-wide. The "What's contributing"
 * breakdown below them is explicitly local-machine attribution, so it is not
 * read here — treating it as account usage is the mistake the contract calls out.
 *
 * Vendor text is kept on a stored reading and quoted to the terminal and GitHub, so control and
 * invisible formatting characters are dropped, and unread lines are bounded in length and number.
 */
export function parseUsageReport(report: string, observedAt: string): UsageReport {
  const windows: UsageWindow[] = [];
  const unread: string[] = [];
  for (const rawLine of report.split('\n')) {
    const line = rawLine.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '').trim();
    if (line.startsWith("What's contributing")) break;
    const m = USAGE_LINE.exec(line);
    if (!m) {
      if (line.startsWith('Current ')) unread.push(line);
      continue;
    }
    const [, label, modelQualifier, percent, segments] = m;
    // A model-specific weekly bucket is its own limit, not the account weekly one.
    const isModelSpecific = modelQualifier !== undefined && modelQualifier !== 'all models';
    const vendorLabel = label!;
    const window: UsageWindow = {
      kind: isModelSpecific ? 'other' : classifyWindow(undefined, vendorLabel),
      usedPercent: Number(percent),
      vendorLabel,
    };
    const afterResets = /·\s*resets\b(.*)$/.exec(segments!)?.[1]?.trim();
    if (afterResets !== undefined) {
      const segment = afterResets.split('·')[0]!.trim();
      if (resetInstant(segment, observedAt)) {
        window.resetsAt = segment;
      } else {
        // The percentage still gates admission. Keep the whole reset text, which may hold a `·`.
        if (afterResets !== '') window.resetsAt = cut(afterResets);
        unread.push(line);
      }
    }
    windows.push(window);
  }
  const kept = unread.slice(0, MAX_UNREAD_LINES).map(cut);
  if (unread.length > kept.length) kept.push(`… and ${unread.length - kept.length} more unread line(s)`);
  return { windows, unrecognized: kept };
}

function findManifestPath(text: string): string | undefined {
  return /(\/[\w./-]*\.manifest-dev\/manifests\/manifest-[\w-]+\.md)/.exec(text)?.[1];
}

function quoteArg(a: string): string {
  return /[\s"']/.test(a) ? JSON.stringify(a) : a;
}
