import { resolve } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { createCoordinatorCommands } from '../commands.js';
import { actOnStageItem, coordinatorCommands } from '../loop/pass.js';
import { GitRepo } from '../loop/git.js';
import { GhStore } from '../loop/github.js';
import { createConsoleCommands } from './commands.js';
import type { ConsoleCommands } from './commands.js';
import { FileStore } from './file-store.js';
import type { FromWorker, ToWorker, WorkerStart } from './projects.js';
import type { Records } from './records.js';
import { consoleTarget, GIT_READ_LIMIT_MS } from './service.js';
import { GH_READ_LIMIT_MS } from './snapshot.js';

/**
 * One project's console, in a thread of its own: the marker prefix its store
 * states is module state (`loop/markers.ts`), so one thread can read one store.
 */

const port = parentPort!;
const send = (message: FromWorker): void => port.postMessage(message);
const describe = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const waiting = new Map<number, { resolve(records: Records): void; reject(err: Error): void }>();
let asked = 0;
/** The shared records are read once, by the thread that started this one. */
const records = (): Promise<Records> => new Promise((done, failed) => {
  const id = ++asked;
  waiting.set(id, { resolve: done, reject: failed });
  send({ type: 'records', id });
});

async function open({ repoPath, storeFile }: WorkerStart): Promise<ConsoleCommands> {
  const repo = new GitRepo(resolve(repoPath));
  const fileStore = storeFile ? new FileStore(resolve(storeFile)) : undefined;
  // The console's own reads are time-limited: one that hung would hold every later read behind it.
  // The merge stage and a policy proposal run as the loop's do.
  const target = await consoleTarget(new GitRepo(repo.path, GIT_READ_LIMIT_MS), fileStore);
  const store = fileStore ?? new GhStore(target.slug, undefined, GH_READ_LIMIT_MS);
  const loopStore = fileStore ?? new GhStore(target.slug);
  const log = (line: string): void => console.log(line);
  return createConsoleCommands({
    target, store, git: repo, coordinator: createCoordinatorCommands(), records,
    mergeStage: (ref) => actOnStageItem({ repo, store: loopStore, commands: coordinatorCommands(undefined, log), log }, 'merge', ref),
  });
}

let commands: ConsoleCommands;

async function call(message: Extract<ToWorker, { type: 'call' }>): Promise<void> {
  try {
    const method = commands[message.method] as (...args: unknown[]) => unknown;
    send({ type: 'result', id: message.id, value: await method(...message.args) });
  } catch (err) {
    send({ type: 'error', id: message.id, name: err instanceof Error ? err.name : 'Error', message: describe(err) });
  }
}

try {
  commands = await open(workerData as WorkerStart);
  port.on('message', (message: ToWorker) => {
    if (message.type === 'call') { void call(message); return; }
    const asker = waiting.get(message.id);
    waiting.delete(message.id);
    if (message.type === 'records') asker?.resolve(message.value);
    else asker?.reject(new Error(message.message));
  });
  commands.start();
  send({ type: 'ready' });
} catch (err) {
  send({ type: 'failed', message: describe(err) });
}
