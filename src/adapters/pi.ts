import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { Outcome } from '../core/outcome.js';
import type { SkillEvidence } from '../core/run.js';
import { killGroup } from '../core/proc.js';
import type { UsageResult } from '../core/usage.js';
import { CodexCloudAdapter } from './codex-cloud.js';
import { LineFramer } from './jsonl.js';
import type {
  DispatchInput, DispatchResult, RuntimeAdapter, RuntimeCapabilities,
} from './types.js';
import { resolveSettings, snapshot, UnsupportedSettingError } from './types.js';
import { recordWorkerState, workerEnvironment } from '../core/worker-env.js';
import type { WorkerEnvironment } from '../core/worker-env.js';

/**
 * Where Pi keeps the manifest-dev distribution it loads skills from.
 *
 * Recorded per run rather than assumed: this machine carries manifest-dev at
 * different versions across runtimes. "The skill ran" is only meaningful
 * alongside which copy of it ran.
 */
const PI_MANIFEST_DEV = process.env['AGENTSYS_PI_MANIFEST_DEV']
  ?? join(homedir(), '.pi', 'agent', 'git', 'github.com', 'doodledood', 'manifest-dev');

/** Pi registers skills as `/skill:<name>`, not `/<name>`. */
const SKILL_COMMAND = 'skill:auto';
const REVIEW_PR_COMMAND = 'skill:review-pr';
const skillCommandFor = (entry: 'skill' | 'review-pr' | 'prompt'): string =>
  (entry === 'review-pr' ? REVIEW_PR_COMMAND : SKILL_COMMAND);

/**
 * Default subscription id for Pi.
 *
 * Pi's configured provider is `openai-codex`, and Codex cloud uses the same id, so
 * by default the two share admission state. That they are the *same ChatGPT account*
 * is an assumption, not a verified fact: Pi and the Codex CLI keep separate
 * credential stores and neither prints a comparable non-secret account identifier.
 * Sharing is the conservative reading — if it is one account this is correct, and if
 * it is two this over-restricts rather than overspends.
 *
 * Every Pi start passes this id as `--provider`, so the setting moves the provider and
 * the meter together. Admission needs a usage reading for the id, and only the Codex
 * meter supplies one, under Codex's id: while the two ids differ, admission refuses
 * every Pi run for want of a reading.
 */
export const PI_DEFAULT_SUBSCRIPTION = process.env['AGENTSYS_PI_SUBSCRIPTION'] ?? 'openai-codex';

/**
 * The model a start names when no tier chose one: the readiness probe, and a
 * dispatch with no approved tier. Pi takes `--provider` only together with
 * `--model`, so every start names both.
 */
const PI_DEFAULT_MODEL = 'gpt-6-astra';

/**
 * How long Pi gets to answer each request before the adapter acts on the silence.
 *
 * Pi answers `get_commands` 1-2 seconds after it starts (measured on Pi 1.10.0 with
 * the provider named); 15 seconds is about ten times that. A Pi that exits ends the
 * wait at once whatever these say.
 */
export interface PiWaits {
  commandsMs: number;
  promptAckMs: number;
  stateMs: number;
}

export const PI_WAITS: PiWaits = { commandsMs: 15_000, promptAckMs: 30_000, stateMs: 10_000 };

/**
 * The three ways a Pi start can fail before its task prompt is sent, kept apart so a
 * run record, a status comment and a fault can each say which one happened.
 */
export type PiStartFailure = 'exited-at-startup' | 'no-answer' | 'answered-without-skill';

/** Written after a confirmed stop on a path whose evidence may be reconciled. */
const STOP_MARKER = 'agentsys_local_process_stopped';
/**
 * Written after a confirmed stop of a run whose prompt Pi rejected or never acknowledged. It is a
 * different type so no reader can take it for the marker that lets a settled run
 * reconcile as completed.
 */
const UNACKNOWLEDGED_STOP_MARKER = 'agentsys_unacknowledged_process_stopped';

/** An empty id would start Pi with no provider named and meter nothing; undefined when one is set. */
function subscriptionMissing(id: string): Pick<Outcome, 'summary' | 'nextAction'> | undefined {
  if (id.trim() !== '') return undefined;
  return {
    summary: 'AGENTSYS_PI_SUBSCRIPTION is set but empty, so no Pi run has a provider to name or a subscription to meter.',
    nextAction: 'Unset AGENTSYS_PI_SUBSCRIPTION to use the default, `openai-codex`, or set it to a provider name Pi knows.',
  };
}

export const PI_CAPABILITIES: RuntimeCapabilities = {
  runtime: 'pi-local',
  subscriptionId: PI_DEFAULT_SUBSCRIPTION,
  supportsModelSelection: true,
  supportsEffortSelection: true,
  effortLevels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  reportsEffectiveSettings: true,
  acceptsCallerSessionId: true,
  skillInvocationForm: `/${SKILL_COMMAND} <task> or /${REVIEW_PR_COMMAND} <task>`,
};

export class PiEvidenceError extends Error {
  constructor(
    message: string,
    public readonly localProcessStopped: boolean,
    public readonly processId: number | undefined,
    public readonly sessionId?: string,
  ) {
    super(message);
    this.name = 'PiEvidenceError';
  }
}

export class PiTeardownError extends Error {
  constructor(
    message: string,
    public readonly processId: number | undefined,
    public readonly localProcessStopped: boolean,
    public readonly streamsDrained: boolean,
    public readonly sessionId?: string,
  ) {
    super(message);
    this.name = 'PiTeardownError';
  }
}

interface RpcResponse {
  type: 'response';
  id?: string;
  command: string;
  success: boolean | undefined;
  data?: Record<string, unknown>;
  error?: string;
}

export class PiAdapter implements RuntimeAdapter {
  readonly capabilities = PI_CAPABILITIES;

  newSessionId(): string {
    return randomUUID();
  }

  constructor(
    private readonly bin = 'pi',
    private readonly distributionRoot = PI_MANIFEST_DEV,
    /**
     * How this adapter reads its subscription's usage. Pi has none of its own, and
     * the subscription is Codex's, so the Codex adapter is the reader. Injectable so
     * a test can drive both outcomes without a vendor binary.
     */
    private readonly usageReader: { readUsage(): Promise<UsageResult> } = new CodexCloudAdapter(),
    private readonly appendEvidence: (path: string, data: string | Uint8Array, encoding?: BufferEncoding) => void =
      (path, data, encoding) => appendFileSync(path, data, encoding),
    private readonly teardownTimeoutMs = 10_000,
    waits: Partial<PiWaits> = {},
  ) {
    this.waits = { ...PI_WAITS, ...waits };
  }

  private readonly waits: PiWaits;

  /**
   * The arguments that start Pi in RPC mode. The provider is the subscription
   * admission meters, so one setting (`AGENTSYS_PI_SUBSCRIPTION`) moves both: a run
   * on any other provider would be spend nothing meters.
   */
  private startArgs(model: string): string[] {
    return ['--mode', 'rpc', '--provider', this.capabilities.subscriptionId, '--model', model];
  }

  private codexUsage(): Promise<UsageResult> {
    return this.usageReader.readUsage();
  }

  /**
   * Pi exposes no account-usage interface of its own.
   *
   * Its provider's usage lives behind the Codex app-server, so this reports the
   * gap rather than inventing a reading. Under INV-G8 a missing reading blocks
   * admission, which is the intended consequence.
   */
  async readUsage(): Promise<UsageResult> {
    // Pi has no usage surface of its own, but its subscription does, and the Codex
    // adapter already knows how to ask and how to tell a failed sign-in from a
    // server that will not start. Asserting a cause here instead produced a message
    // that named the wrong remedy once the real failure changed underneath it: the
    // app-server starts perfectly well and the vendor rejects the refresh token.
    const { subscriptionId } = this.capabilities;
    const missing = subscriptionMissing(subscriptionId);
    if (missing) {
      return { ok: false, unavailable: { subscriptionId, reason: missing.summary, operatorAction: missing.nextAction, source: 'AGENTSYS_PI_SUBSCRIPTION', attemptedAt: new Date().toISOString() } };
    }
    const viaCodex = await this.codexUsage();
    if (viaCodex.ok) return viaCodex;
    return {
      ok: false,
      unavailable: {
        ...viaCodex.unavailable,
        subscriptionId: this.capabilities.subscriptionId,
        source: `pi (no usage interface); read through ${viaCodex.unavailable.source}`,
      },
    };
  }

  /**
   * Whether Pi can start on the metered provider and, for a skill entry, offers the
   * skill. It starts `pi --mode rpc --no-session` and asks `get_commands`, the same
   * first request a dispatch makes. It sends no prompt and leaves Pi's files as they were:
   * `--no-session` keeps no session, and `--offline` stops the model catalogue refresh
   * Pi otherwise saves in its own directory on a start. A Pi that cannot start is caught here,
   * once per pass, instead of by a dispatch that spends an attempt.
   */
  async checkReadiness(entry: 'skill' | 'review-pr' | 'prompt' = 'skill'): Promise<Outcome | undefined> {
    const missing = this.setupMissing(entry);
    if (missing) return missing;
    const args = [...this.startArgs(PI_DEFAULT_MODEL), '--no-session', '--offline'];
    const probe = await probeCommands(this.bin, args, this.waits.commandsMs, this.teardownTimeoutMs);
    if (probe.spawnError) {
      return {
        kind: 'setup-blocked',
        summary: `Could not start "${this.bin}": ${probe.spawnError}`,
        nextAction: `Check that ${this.bin} is installed and on PATH for the process running agentsys, then re-run.`,
      };
    }
    const failure = startFailureOf(probe, entry === 'prompt' ? undefined : skillCommandFor(entry));
    if (!failure) return undefined;
    return {
      kind: 'setup-blocked',
      summary: startFailureSummary(failure, probe, skillCommandFor(entry), this.bin, this.waits.commandsMs),
      nextAction: startFailureNextAction(failure, `${this.bin} ${args.join(' ')}`),
      details: { startFailure: failure, ...(probe.errorLine ? { stderr: probe.errorLine } : {}) },
    };
  }

  /** What a start needs that can be checked without one: a subscription id, and for a skill entry the manifest-dev skill on disk. */
  private setupMissing(entry: 'skill' | 'review-pr' | 'prompt'): Outcome | undefined {
    const unmetered = subscriptionMissing(this.capabilities.subscriptionId);
    if (unmetered) return { kind: 'setup-blocked', ...unmetered };
    if (entry === 'prompt') return undefined;
    const skillPath = entry === 'review-pr'
      ? join(this.distributionRoot, 'claude-plugins/manifest-dev-tools/skills/review-pr/SKILL.md')
      : join(this.distributionRoot, 'claude-plugins/manifest-dev/skills/auto/SKILL.md');
    if (existsSync(skillPath)) return undefined;
    return {
      kind: 'setup-blocked',
      summary: `Pi has no manifest-dev ${entry === 'review-pr' ? 'review-pr' : 'auto'} skill at ${skillPath}.`,
      nextAction:
        'Install or update the manifest-dev package for Pi (`pi install git:github.com/doodledood/manifest-dev`), then re-run.',
    };
  }

  /** Version of the distribution Pi will actually load, for the run record. */
  distributionVersion(): string {
    try {
      const pkg = JSON.parse(
        readFileSync(join(this.distributionRoot, 'package.json'), 'utf8'),
      ) as { name?: string; version?: string };
      return `${pkg.name ?? 'unknown'}@${pkg.version ?? 'unknown'}`;
    } catch {
      return 'unknown';
    }
  }

  async dispatch(input: DispatchInput): Promise<DispatchResult> {
    const worker = workerEnvironment();
    try {
      return await this.dispatchIn(input, worker);
    } finally {
      worker.dispose();
    }
  }

  private async dispatchIn(input: DispatchInput, worker: WorkerEnvironment): Promise<DispatchResult> {
    if (input.entry === 'interactive') throw new Error('Legacy adapter cannot execute guarded interactive work.');
    // The approved tier outranks this adapter's own default and is outranked in
    // turn by what the caller named, which `resolveSettings` prefers.
    const resolved = resolveSettings(this.capabilities, input.settings, {
      model: input.approvedTier?.model ?? PI_DEFAULT_MODEL,
      effort: input.approvedTier?.effort ?? 'high',
    });

    const entry = input.entry ?? 'skill';
    const viaSkill = entry !== 'prompt';
    const skillCommand = skillCommandFor(entry);
    // Only what needs no start: this start's own `get_commands` is the probe, so a
    // second start to ask the same question would add nothing.
    const notReady = this.setupMissing(entry);
    if (notReady) {
      return {
        outcome: {
          ...notReady, kind: 'checks-failed', taskId: input.taskId, runId: input.runId,
          summary: `${notReady.summary} No task prompt was sent.`,
          promptNotSent: true,
        },
        settings: snapshot(this.capabilities, input.settings, resolved),
      };
    }
    if (resolved.model === 'vendor-default') {
      // Pi takes `--provider` only with `--model`; its own default could be any
      // provider, and a run there would be spend admission does not meter.
      throw new UnsupportedSettingError(
        `pi-local runs only on a named model under the metered provider "${this.capabilities.subscriptionId}"; vendor-default would let Pi choose another provider.`,
        'model',
      );
    }

    const workerState = recordWorkerState(input.evidenceDir, worker);
    const eventLog = join(input.evidenceDir, 'pi-rpc-events.jsonl');

    const args = this.startArgs(resolved.model);
    if (resolved.effort !== 'vendor-default') args.push('--thinking', resolved.effort);
    if (input.sessionId) args.push('--session-id', input.sessionId);

    const message = viaSkill ? `/${skillCommand} ${input.task}` : input.task;
    const invocation = viaSkill
      ? `${this.bin} ${args.join(' ')}  <<< ${message}`
      : `${this.bin} ${args.join(' ')}  <<< <prompt as given>`;
    const proc = spawn(this.bin, args, {
      cwd: input.repoPath, env: worker.env, stdio: ['pipe', 'pipe', 'pipe'], detached: true,
    });

    // A ChildProcess with no 'error' listener throws on the event loop when the
    // binary is missing, which no enclosing try/catch can see. Capture it instead.
    let spawnError: Error | undefined;
    proc.on('error', (err: Error) => {
      spawnError = err;
    });
    // A Pi that exits answers nothing more: every wait below ends on exit too.
    let exited = false;
    proc.on('exit', () => { exited = true; });
    const stderrLines = new StderrLines();
    // ChildProcess 'close' waits for the leader to exit. The pipes can drain
    // while a stubborn leader/group is still alive, and that is useful recovery
    // evidence in its own right.
    let stdoutDrained = false;
    let stderrDrained = false;
    proc.stdout.on('end', () => { stdoutDrained = true; });
    proc.stderr.on('end', () => { stderrDrained = true; });
    const streamsDrained = (): boolean => stdoutDrained && stderrDrained;
    let observedSessionId = input.sessionId;

    let evidenceError: Error | undefined;
    let signalEvidenceFailure!: () => void;
    const evidenceFailure = new Promise<void>((resolve) => { signalEvidenceFailure = resolve; });
    const failEvidence = (path: string, err: unknown): void => {
      if (evidenceError) return;
      evidenceError = new Error(`Could not retain Pi evidence at ${path}: ${err instanceof Error ? err.message : String(err)}`);
      if (proc.pid !== undefined) killGroup(proc.pid);
      else proc.kill();
      signalEvidenceFailure();
    };
    const stopOnEvidenceFailure = async (): Promise<void> => {
      if (!evidenceError) return;
      proc.stdin.destroy();
      const localProcessStopped = await stopGroup(proc, this.teardownTimeoutMs, this.teardownTimeoutMs);
      throw new PiEvidenceError(evidenceError.message, localProcessStopped, proc.pid, observedSessionId);
    };
    // Killing Pi with a pending RPC write can emit EPIPE after the write call returns.
    proc.stdin.on('error', () => { /* The evidence error is reported through dispatch. */ });

    const framer = new LineFramer();
    const lines: string[] = [];
    const recordEvent = (line: string): void => {
      if (evidenceError) return;
      try {
        const event: unknown = JSON.parse(line);
        if (isRecord(event)) line = JSON.stringify({ ...event, agentsysReceivedAt: new Date().toISOString() });
      } catch { /* Preserve malformed runtime output as evidence too. */ }
      try {
        this.appendEvidence(eventLog, `${line}\n`, 'utf8');
        lines.push(line);
      } catch (err) {
        failEvidence(eventLog, err);
      }
    };
    recordEvent(JSON.stringify({ type: 'agentsys_phase', phase: 'process-started', processId: proc.pid }));
    const responses = new Map<string, RpcResponse>();
    let settled = false;

    proc.stderr.on('data', (d: Buffer) => {
      stderrLines.push(d);
      if (evidenceError) return;
      const stderrLog = join(input.evidenceDir, 'pi-stderr.log');
      try {
        this.appendEvidence(stderrLog, d);
      } catch (err) {
        failEvidence(stderrLog, err);
      }
    });

    const send = (msg: Record<string, unknown>): void => {
      proc.stdin.write(`${JSON.stringify(msg)}\n`);
    };

    /**
     * Stop Pi and prove it: the process group absent, both pipes drained and the
     * evidence retained. Only then is a stop marker written. `stopped` marks a run
     * that may be reconciled from its evidence; `unacknowledged` a run whose prompt Pi
     * rejected or never acknowledged, which ends no better than "no confirmed success".
     */
    const closeChild = async (marker: 'stopped' | 'unacknowledged'): Promise<void> => {
      proc.stdin.end();
      // A Pi that exited may have left a process of its group still writing why.
      if (exited) await waitFor(streamsDrained, LAST_WORDS_MS);
      // Pi gets the whole teardown time to end on the first signal: it may be saving work.
      const processStopped = await stopGroup(proc, this.teardownTimeoutMs, this.teardownTimeoutMs);
      // An 'exit' may precede the last pipe callback. Do not assert that the
      // evidence is complete until both readable streams report EOF.
      await waitFor(streamsDrained, this.teardownTimeoutMs);
      await stopOnEvidenceFailure();
      if (streamsDrained()) {
        for (const line of framer.flush()) recordEvent(line);
        await stopOnEvidenceFailure();
        // Pipe EOF is useful for diagnosis, but does not prove that escaped
        // descendants stopped. Only the final marker certifies local teardown.
        recordEvent(JSON.stringify({ type: 'agentsys_phase', phase: 'streams-closed' }));
        await stopOnEvidenceFailure();
      }
      if (!streamsDrained() || !processStopped) {
        throw new PiTeardownError(
          !streamsDrained() ? 'Pi evidence streams did not drain after process teardown.'
            : 'Pi local process group could not be confirmed stopped after teardown.',
          proc.pid, processStopped, streamsDrained(), observedSessionId,
        );
      }
      // The last evidence write. An unacknowledged prompt may still have emitted
      // agent_settled, so its marker is a different type that reconcile maps to
      // checks-failed and never to completed (docs/adr/20261221-unacknowledged-pi-run-ends-final-on-equal-proof.md).
      recordEvent(JSON.stringify({ type: marker === 'stopped' ? STOP_MARKER : UNACKNOWLEDGED_STOP_MARKER }));
      await stopOnEvidenceFailure();
    };

    const settledPromise = new Promise<void>((resolve) => {
      proc.stdout.on('data', (d: Buffer) => {
        if (evidenceError) return;
        for (const line of framer.push(d.toString('utf8'))) {
          if (line.trim() === '') continue;
          recordEvent(line);
          if (evidenceError) return;
          let msg: { type?: string; id?: string } | undefined;
          try {
            msg = JSON.parse(line) as { type?: string; id?: string };
          } catch {
            continue; // a non-JSON line is kept in the log but cannot be acted on
          }
          if (msg.type === 'response' && typeof msg.id === 'string') {
            // Preserve unknown separately from explicit acceptance or rejection:
            // a missing or malformed flag does not prove the run never started.
            const raw = msg as Record<string, unknown>;
            responses.set(msg.id, {
              type: 'response',
              id: msg.id,
              command: typeof raw['command'] === 'string' ? raw['command'] : '',
              success: typeof raw['success'] === 'boolean' ? raw['success'] : undefined,
              ...(isRecord(raw['data']) ? { data: raw['data'] } : {}),
              ...(typeof raw['error'] === 'string' ? { error: raw['error'] } : {}),
            });
          }
          // `agent_settled`, not `agent_end`: agent_end can still be followed by a
          // retry or a queued continuation, so treating it as done would cut the run off.
          if (msg.type === 'agent_settled') {
            settled = true;
            resolve();
          }
        }
      });
      proc.on('exit', () => resolve());
    });

    // Prove the skill is registered before relying on it. Pi's print mode silently
    // passes `/skill:...` through as literal text; asking the runtime what commands
    // it has is the difference between "the skill ran" and "the words were typed".
    await stopOnEvidenceFailure();
    send({ id: 'cmds', type: 'get_commands' });
    await waitFor(() => responses.has('cmds') || exited || spawnError !== undefined || evidenceError !== undefined, this.waits.commandsMs);
    await stopOnEvidenceFailure();
    if (spawnError) {
      // A failed spawn has no child or pipes to drain; polling for an exit code
      // here would turn a known setup error into a teardown timeout.
      if (proc.pid !== undefined) await closeChild('stopped');
      return {
        outcome: {
          kind: 'checks-failed',
          taskId: input.taskId,
          runId: input.runId,
          summary: `Could not start "${this.bin}": ${spawnError.message}. No task prompt was sent.`,
          nextAction: `Check that ${this.bin} is installed and on PATH, then re-run.`,
          promptNotSent: true,
        },
        settings: snapshot(this.capabilities, input.settings, resolved),
      };
    }
    const commandsResponse = responses.get('cmds');
    const startFailure = startFailureOf(
      { answered: commandsResponse !== undefined, commands: extractCommandNames(commandsResponse), exited },
      viaSkill ? skillCommand : undefined,
    );
    if (startFailure) {
      const { exitCode } = proc;
      const exitedOnItsOwn = exited;
      // Nothing was sent but `get_commands`, so a confirmed stop ends the run final
      // whichever way the start failed; an unconfirmed one throws and stays uncertain.
      await closeChild('stopped');
      const probe = describeStart(commandsResponse, exitedOnItsOwn, exitCode, stderrLines.errorLine);
      return {
        outcome: {
          kind: 'checks-failed',
          taskId: input.taskId,
          runId: input.runId,
          summary: `${sentence(startFailureSummary(startFailure, probe, skillCommand, this.bin, this.waits.commandsMs))} No task prompt was sent.`,
          nextAction: startFailureNextAction(startFailure, `${this.bin} ${args.join(' ')}`),
          promptNotSent: true,
          details: {
            startFailure,
            ...(probe.errorLine ? { stderr: probe.errorLine } : {}),
            ...(startFailure === 'answered-without-skill' ? { commandsSeen: probe.commands.slice(0, 25) } : {}),
          },
        },
        settings: snapshot(this.capabilities, input.settings, resolved),
      };
    }

    recordEvent(JSON.stringify({ type: 'agentsys_phase', phase: 'prompt-sent' }));
    await stopOnEvidenceFailure();
    send({ id: 'prompt', type: 'prompt', message });
    await waitFor(() => responses.has('prompt') || exited || evidenceError !== undefined, this.waits.promptAckMs);
    await stopOnEvidenceFailure();
    const promptResponse = responses.get('prompt');
    if (promptResponse?.success !== true) {
      const rejected = promptResponse?.success === false;
      if (rejected) {
        // The marker of a prompt Pi did not take: should the coordinator die before it saves
        // the outcome below, recovery still settles the run, and never as completed.
        await closeChild('unacknowledged');
        return {
          outcome: {
            kind: 'refused',
            taskId: input.taskId,
            runId: input.runId,
            summary: `Pi rejected the prompt: ${promptResponse.error ?? 'no reason supplied'}`,
            nextAction: 'Inspect the retained event log, then re-dispatch.',
            details: { eventLog },
          },
          settings: snapshot(this.capabilities, input.settings, resolved),
        };
      }
      // Why, read before the stop below ends the process either way.
      const exitedUnasked = exited && !promptResponse;
      const why = promptResponse ? 'its response carried no boolean success flag'
        : exitedUnasked ? `Pi exited (exit code ${proc.exitCode ?? 'unknown'}) before acknowledging it`
          : `no response within ${this.waits.promptAckMs / 1000}s`;
      // Final on equal proof (docs/adr/20261221-unacknowledged-pi-run-ends-final-on-equal-proof.md):
      // the stop below proves what the success path proves, so the run ends
      // checks-failed. A stop it cannot prove throws and the run stays uncertain.
      await closeChild('unacknowledged');
      const errorLine = exitedUnasked ? stderrLines.errorLine : undefined;
      return {
        outcome: {
          kind: 'checks-failed',
          taskId: input.taskId,
          runId: input.runId,
          summary: `Pi did not acknowledge the prompt: ${why}${errorLine ? `: ${errorLine}` : ''}. Pi was stopped and its stop confirmed; no confirmed success, delivery unverified.`,
          nextAction: 'Read the retained event log and inspect what the local run changed before dispatching again.',
          details: { eventLog, unacknowledged: true },
        },
        settings: snapshot(this.capabilities, input.settings, resolved),
      };
    }

    await Promise.race([
      settledPromise,
      evidenceFailure,
      sleep(input.timeoutMs ?? 3_600_000),
    ]);
    await stopOnEvidenceFailure();

    // Read back what actually ran before shutting the session down.
    send({ id: 'state', type: 'get_state' });
    await waitFor(() => responses.has('state') || exited || evidenceError !== undefined, this.waits.stateMs);
    await stopOnEvidenceFailure();
    const state = responses.get('state')?.data;
    if (typeof state?.['sessionId'] === 'string') observedSessionId = state['sessionId'];

    // Read before the stop below ends the process either way.
    const ownExit = exited ? `exited (exit code ${proc.exitCode ?? 'unknown'})` : undefined;
    await closeChild('stopped');
    const errorLine = ownExit ? stderrLines.errorLine : undefined;
    const pisWords = errorLine ? `: ${errorLine}` : '';

    const skill: SkillEvidence = {
      distributionPath: this.distributionRoot,
      distributionVersion: this.distributionVersion(),
      invocation,
      continuation: settled ? 'completed' : 'interrupted',
    };
    const manifestPath = findManifestPath(lines);
    if (manifestPath) skill.manifestPath = manifestPath;

    const sessionId = observedSessionId;

    return {
      outcome: settled
        ? {
            kind: 'completed',
            taskId: input.taskId,
            runId: input.runId,
            // Without its state the settings Pi ran with stay unknown, and this says why.
            summary: ownExit && !state ? `Pi run settled. Pi then ${ownExit} before it answered get_state${pisWords}` : 'Pi run settled.',
            nextAction: 'Review the generated manifest and the run evidence.',
            details: { eventLog, ...(manifestPath ? { manifestPath } : {}), ...(errorLine ? { stderr: errorLine } : {}) },
          }
        : {
            kind: 'checks-failed',
            taskId: input.taskId,
            runId: input.runId,
            summary: ownExit ? `Pi ${ownExit} without reporting \`agent_settled\`${pisWords}`
              : 'The local Pi process ended without reporting `agent_settled`.',
            nextAction: 'Read the retained event log and inspect what the local run changed before dispatching again.',
            details: { eventLog, ...(errorLine ? { stderr: errorLine } : {}) },
          },
      settings: snapshot(this.capabilities, input.settings, resolved, {
        ...(typeof state?.['thinkingLevel'] === 'string' ? { effort: state['thinkingLevel'] } : {}),
        ...(modelIdOf(state?.['model']) ? { model: modelIdOf(state?.['model'])! } : {}),
      }),
      ...(sessionId ? { sessionId } : {}),
      skill,
      artifacts: { eventLog, workerState },
    };
  }

  reconcile(sessionId: string, evidenceDir?: string): Promise<Outcome> {
    const evidence = readPiEvidence(evidenceDir);
    if (evidence.unacknowledgedStop) {
      // Final on equal proof: the stop was confirmed as the success path confirms
      // it, but nothing confirms the run did its work, whatever agent_settled says.
      return Promise.resolve({
        kind: 'checks-failed',
        summary: `Pi session ${sessionId} was stopped, with its stop confirmed, and either rejected its prompt or never acknowledged it; no confirmed success.`,
        nextAction: 'Read the retained event log and inspect what the local run changed before dispatching again.',
        ...(evidence.eventLog ? { details: { eventLog: evidence.eventLog, unacknowledged: true } } : {}),
      });
    }
    if (evidence.settled && ((!evidence.hasLocalPhase && !evidence.processStopped) ||
      (evidence.processStopped && evidence.promptSent))) {
      return Promise.resolve({
        kind: 'completed',
        summary: `Pi session ${sessionId} reported agent_settled in retained local evidence.`,
        nextAction: 'Review the generated manifest and the run evidence.',
        ...(evidence.eventLog ? { details: { eventLog: evidence.eventLog } } : {}),
      });
    }
    if (evidence.processStopped) {
      // A recorded start without a prompt-sent phase is an early setup failure;
      // the same terminal accounting applies, but the review tier did not run.
      // A retained start and final stop bound the whole local dispatch. Other
      // phase markers alone do not establish that the prompt was never sent.
      const promptNotSent = evidence.processStarted && !evidence.promptSent;
      return Promise.resolve({
        kind: 'checks-failed',
        summary: promptNotSent ? `Pi session ${sessionId} stopped before a task prompt was sent.`
          : `Pi session ${sessionId} ended locally without reporting agent_settled.`,
        nextAction: 'Read the retained event log and inspect what the local run changed before dispatching again.',
        ...(promptNotSent ? { promptNotSent: true } : {}),
        ...(evidence.eventLog ? { details: { eventLog: evidence.eventLog } } : {}),
      });
    }
    // For new-form evidence, neither settlement, pipe EOF nor absence of the
    // original process group proves escaped descendants stopped. The final
    // marker (or operator stop attestation) is required to release admission.
    return Promise.resolve({
      kind: 'remote-uncertain',
      summary: `Pi session ${sessionId} has no final local-stop marker; task and process state remain uncertain.`,
      nextAction: `Quiesce the coordinator, inspect the session under ~/.pi/agent/sessions and check the group and escaped descendants. Once all work is stopped, use \`agentsys resolve-pi\` with operator attestation before retrying.`,
      ...(evidence.eventLog ? { details: { eventLog: evidence.eventLog, ...(evidence.processId !== undefined ? { processId: evidence.processId } : {}) } } : {}),
    });
  }
}

interface PiEvidence {
  settled: boolean;
  unacknowledgedStop: boolean;
  hasLocalPhase: boolean;
  processStarted: boolean;
  promptSent: boolean;
  processStopped: boolean;
  processId?: number;
  eventLog?: string;
}

export function retainedPiProcessId(evidenceDir: string | undefined): number | undefined {
  return readPiEvidence(evidenceDir).processId;
}

function readPiEvidence(evidenceDir: string | undefined): PiEvidence {
  const none: PiEvidence = { settled: false, unacknowledgedStop: false, hasLocalPhase: false, processStarted: false, promptSent: false, processStopped: false };
  if (!evidenceDir) return none;
  const eventLog = join(evidenceDir, 'pi-rpc-events.jsonl');
  if (!existsSync(eventLog)) return none;

  let settled = false;
  let unacknowledgedStop = false;
  let hasLocalPhase = false;
  let processStarted = false;
  let promptSent = false;
  let processStopped = false;
  let processId: number | undefined;
  for (const line of readFileSync(eventLog, 'utf8').split('\n')) {
    if (line.trim() === '') continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line) as unknown;
    } catch {
      continue;
    }
    if (!isRecord(raw)) continue;
    if (raw['type'] === 'agent_settled') settled = true;
    if (raw['type'] === 'agentsys_phase') {
      hasLocalPhase = true;
      if (raw['phase'] === 'prompt-sent') promptSent = true;
      if (raw['phase'] === 'process-started') {
        processStarted = true;
        processId = validProcessId(raw['processId']) ? raw['processId'] : undefined;
      }
    }
    if (raw['type'] === STOP_MARKER) processStopped = true;
    if (raw['type'] === UNACKNOWLEDGED_STOP_MARKER) unacknowledgedStop = true;
  }
  return { settled, unacknowledgedStop, hasLocalPhase, processStarted, promptSent, processStopped, ...(processId !== undefined ? { processId } : {}), eventLog };
}

function validProcessId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function processGroupAbsent(
  pid: number | undefined,
  probe: (groupId: number, signal: 0) => void = (groupId, signal) => { process.kill(groupId, signal); },
): boolean {
  if (!validProcessId(pid)) return false;
  try {
    probe(-pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/** What one Pi start showed before any prompt: whether it answered, what it offered, how it ended. */
interface StartObservation {
  answered: boolean;
  commands: string[];
  exited: boolean;
  exitCode?: number | null;
  /** Pi's own `Error:` line from stderr, word for word; else its last stderr line. */
  errorLine?: string;
  spawnError?: string;
}

function startFailureOf(
  start: Pick<StartObservation, 'answered' | 'commands' | 'exited'>, skill: string | undefined,
): PiStartFailure | undefined {
  if (!start.answered) return start.exited ? 'exited-at-startup' : 'no-answer';
  if (skill !== undefined && !start.commands.includes(skill)) return 'answered-without-skill';
  return undefined;
}

function startFailureSummary(failure: PiStartFailure, start: StartObservation, skill: string, bin: string, waitedMs: number): string {
  switch (failure) {
    case 'exited-at-startup':
      return `Pi exited at startup (exit code ${start.exitCode ?? 'unknown'}) before answering get_commands${start.errorLine ? `: ${start.errorLine}` : '.'}`;
    case 'no-answer':
      return `Pi did not answer get_commands within ${waitedMs / 1000}s; "${bin}" was still running at the deadline.`;
    case 'answered-without-skill':
      return `Pi answered get_commands without "${skill}"; it did not register the skill${start.errorLine ? `, and wrote: ${start.errorLine}` : '.'}`;
  }
}

function startFailureNextAction(failure: PiStartFailure, commandLine: string): string {
  switch (failure) {
    case 'exited-at-startup':
      return `Run \`${commandLine}\` by hand to see the failure, and repair Pi or its settings. The loop finds the repair on its next pass, with no operator command.`;
    case 'no-answer':
      return `Run \`${commandLine}\` by hand and send {"id":"cmds","type":"get_commands"} to see why Pi does not answer, then repair it.`;
    case 'answered-without-skill':
      return 'Check that skill commands are enabled in ~/.pi/agent/settings.json and that the manifest-dev package is installed, then re-run.';
  }
}

/** Close a text that ends in Pi's own words, which need not end as a sentence. */
const sentence = (text: string): string => (/[.!?]$/.test(text) ? text : `${text}.`);

/** How long a Pi that exited may still have something to say through a process it left behind. */
const LAST_WORDS_MS = 500;

/** No line Pi reports a failure on is this long; past it the rest of a line is dropped. */
const STDERR_LINE_MAX = 16_384;

/**
 * What Pi's stderr says went wrong, kept line by line as it streams: the first `Error:`
 * line word for word, however much was written around it, else the last line written.
 */
class StderrLines {
  private readonly decoder = new StringDecoder('utf8');
  private partial = '';
  private firstError: string | undefined;
  private last: string | undefined;

  push(chunk: Buffer): void {
    const lines = (this.partial + this.decoder.write(chunk)).split('\n');
    this.partial = lines.pop()!.slice(0, STDERR_LINE_MAX);
    for (const line of lines) this.keep(line);
  }

  private keep(line: string): void {
    const text = line.slice(0, STDERR_LINE_MAX).trim();
    if (text === '') return;
    this.last = text;
    if (text.startsWith('Error:')) this.firstError ??= text;
  }

  /** Read once the pipe is drained: a last line without a newline counts too. */
  get errorLine(): string | undefined {
    this.keep(this.partial);
    return this.firstError ?? this.last;
  }
}

function describeStart(response: RpcResponse | undefined, exited: boolean, exitCode: number | null, errorLine: string | undefined): StartObservation {
  return {
    answered: response !== undefined, commands: extractCommandNames(response), exited, exitCode,
    ...(errorLine ? { errorLine } : {}),
  };
}

/**
 * Start Pi with `args`, ask `get_commands`, and stop it: the readiness probe. It sends
 * no prompt; what else Pi leaves behind is up to the caller's `args`.
 *
 * It runs in the coordinator's own folder and environment, unlike a dispatch: the question
 * is whether this installation starts, asked before any repository or worker state exists.
 * What a repository's own Pi settings break is met by the dispatch's own `get_commands`.
 */
async function probeCommands(bin: string, args: string[], answerMs: number, teardownMs: number): Promise<StartObservation> {
  let proc: ChildProcess;
  try {
    proc = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  } catch (err) {
    return { answered: false, commands: [], exited: true, spawnError: err instanceof Error ? err.message : String(err) };
  }
  let spawnError: string | undefined;
  let exited = false;
  const stderr = new StderrLines();
  let drained = false;
  let response: RpcResponse | undefined;
  proc.on('error', (err: Error) => { spawnError = err.message; });
  proc.on('exit', () => { exited = true; });
  proc.stdin!.on('error', () => { /* Pi may exit before reading the request. */ });
  proc.stderr!.on('data', (d: Buffer) => { stderr.push(d); });
  proc.stderr!.on('end', () => { drained = true; });
  const framer = new LineFramer();
  proc.stdout!.on('data', (d: Buffer) => {
    for (const line of framer.push(d.toString('utf8'))) {
      try {
        const msg = JSON.parse(line) as Record<string, unknown>;
        if (msg['type'] === 'response' && msg['id'] === 'cmds') {
          response = {
            type: 'response', id: 'cmds', command: 'get_commands',
            success: typeof msg['success'] === 'boolean' ? msg['success'] : undefined,
            ...(isRecord(msg['data']) ? { data: msg['data'] } : {}),
          };
        }
      } catch { /* Not a protocol line. */ }
    }
  });
  proc.stdin!.write(`${JSON.stringify({ id: 'cmds', type: 'get_commands' })}\n`);
  await waitFor(() => response !== undefined || exited || spawnError !== undefined, answerMs);
  // Whether Pi ended on its own, read before the stop below ends it anyway.
  const exitedOnItsOwn = exited;
  const exitCode = proc.exitCode;
  proc.stdin!.end();
  if (exited) await waitFor(() => drained, LAST_WORDS_MS);
  // A probe has no work to lose, so it does not wait long for the first signal.
  await stopGroup(proc, Math.min(1_000, teardownMs), teardownMs);
  // The last chunk can land after the exit. A process outside the group can hold the pipe
  // open for good, so the wait is short.
  await waitFor(() => drained, LAST_WORDS_MS);
  if (spawnError) return { answered: false, commands: [], exited: true, spawnError };
  return describeStart(response, exitedOnItsOwn, exitCode, stderr.errorLine);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function extractCommandNames(response: RpcResponse | undefined): string[] {
  const raw = response?.data?.['commands'];
  if (!Array.isArray(raw)) return [];
  return raw
    .map((c) => (typeof c === 'string' ? c : (c as { name?: unknown })?.name))
    .filter((n): n is string => typeof n === 'string');
}

/** Pull the manifest path the skill reports, so the run record can cite it. */
function findManifestPath(lines: string[]): string | undefined {
  const pattern = /(\/[\w./-]*\.manifest-dev\/manifests\/manifest-[\w-]+\.md)/;
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = pattern.exec(lines[i]!);
    if (m) return m[1];
  }
  return undefined;
}

function modelIdOf(model: unknown): string | undefined {
  if (typeof model === 'string') return model;
  if (model && typeof model === 'object') {
    const id = (model as { id?: unknown }).id;
    if (typeof id === 'string') return id;
  }
  return undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms).unref());
}

/**
 * Stop Pi and its process group: SIGTERM, then SIGKILL for a group that is still there
 * after `graceMs`. A Pi that ignores the first signal would otherwise be left running
 * with nobody watching it. Returns whether the group is shown to be gone.
 */
async function stopGroup(proc: ChildProcess, graceMs: number, killedMs: number): Promise<boolean> {
  if (proc.pid === undefined || groupStopped(proc)) return true;
  killGroup(proc.pid);
  if (await waitForProcessExit(proc, graceMs)) return true;
  killGroup(proc.pid, 'SIGKILL');
  return waitForProcessExit(proc, killedMs);
}

function groupStopped(proc: ChildProcess): boolean {
  if (proc.exitCode === null && proc.signalCode === null) return false;
  return proc.pid === undefined || processGroupAbsent(proc.pid);
}

function waitForProcessExit(proc: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (groupStopped(proc)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const timer = setInterval(() => {
      const done = groupStopped(proc);
      if (done || Date.now() - startedAt >= timeoutMs) {
        clearInterval(timer);
        resolve(done);
      }
    }, 25);
  });
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    // Keep the RPC poll alive even if an evidence error just killed the only
    // child process. The long run timeout still uses the unref'd sleep above.
    await new Promise<void>((resolve) => { setTimeout(resolve, 25); });
  }
  return predicate();
}

export { UnsupportedSettingError };
