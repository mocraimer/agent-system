import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { Actor } from './authority.js';
import { writeJson } from './store.js';

/** The operator this test installation answers to. */
export const OPERATOR: Actor = { kind: 'operator', id: 'operator@example.test' };

/** An agent's own claim of authority. Used to prove such claims are inert. */
export const AGENT_ACTOR: Actor = { kind: 'agent', id: 'run_abc123' };

/** Automation speaking for a CI event. */
export const AUTOMATION_ACTOR: Actor = { kind: 'automation', id: 'github-actions' };

export interface Sandbox {
  root: string;
  cleanup(): void;
}

/**
 * Point the store at a throwaway directory for one test.
 *
 * Tests must not share state: authority and reservations are both read from disk
 * by directory listing, so a leaked record from an earlier test would silently
 * satisfy a later one's precondition.
 */
export function sandbox(operator: string | null = OPERATOR.id): Sandbox {
  const root = mkdtempSync(join(tmpdir(), 'agentsys-test-'));
  process.env['AGENTSYS_STATE'] = root;
  // `null`, not `undefined`: passing `undefined` would select the default parameter
  // and quietly configure an operator in a test that means to have none.
  if (operator !== null) writeJson(join(root, 'config.json'), { operator });
  return {
    root,
    cleanup() {
      rmSync(root, { recursive: true, force: true });
      delete process.env['AGENTSYS_STATE'];
    },
  };
}

/**
 * Make SIGKILL do nothing until the returned function is called, for a test of a stop
 * that cannot be confirmed: no process can refuse the real signal.
 */
export function withoutSigkill(): () => void {
  const real = process.kill;
  process.kill = (pid, signal) => (signal === 'SIGKILL' ? true : real.call(process, pid, signal));
  return () => { process.kill = real; };
}

/**
 * A `PATH` whose `pi` is a stand-in, for a test that runs the built CLI. Without it a
 * dispatch that admission happens to allow starts the machine's own Pi: a real model
 * run, on the operator's subscription, in this checkout. The default stand-in exits at
 * startup; pass a node script body to make it answer.
 */
export function pathWithStubPi(dir: string, body = "process.stderr.write('Error: stub pi\\n'); process.exit(1);"): string {
  const bin = join(dir, 'stub-bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'pi'), `#!/usr/bin/env node\n${body}\n`, 'utf8');
  chmodSync(join(bin, 'pi'), 0o755);
  return `${bin}${delimiter}${process.env['PATH'] ?? ''}`;
}
