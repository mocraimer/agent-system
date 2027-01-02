/** How the browser tests open the console and get to a decision in it. */
import type { FeedOptions } from '../src/console/feed.js';
import { expect, type Page } from '@playwright/test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCoordinatorCommands } from '../dist/commands.js';
import { createConsoleCommands } from '../dist/console/commands.js';
import { FileStore } from '../dist/console/file-store.js';
import { consoleTarget } from '../dist/console/service.js';
import type { Scorecard } from '../dist/eval/scorecard.js';
import { GitRepo } from '../dist/loop/git.js';
import { actOnStageItem, coordinatorCommands } from '../dist/loop/pass.js';
import { startUiServer } from '../dist/ui/server.js';
import type { StoreFile } from '../src/console/file-store.js';
import type { LivePicture } from '../src/console/live.js';
import type { StoreSnapshot } from '../src/console/snapshot.js';
import { consoleFixture, feedOver, JourneyAdapter, lastPass, populatedStore, startConsole, stopConsole, type ConsoleFixture } from './console-fixture.js';

export const stored = (f: ConsoleFixture): StoreFile => JSON.parse(readFileSync(f.storeFile, 'utf8')) as StoreFile;

/** Change the fixture's GitHub behind the console's back. */
export function rewrite(f: ConsoleFixture, edit: (file: StoreFile) => void): void {
  const file = stored(f);
  edit(file);
  writeFileSync(f.storeFile, JSON.stringify(file));
}

export const live = (page: Page): Promise<LivePicture> => page.evaluate(async () => (await fetch('/api/live')).json()) as Promise<LivePicture>;

/** The server reads the store now, as it does for another tab; the page under test hears of it at its next poll. */
export const reread = (page: Page): Promise<unknown> => page.evaluate(async () => (await fetch('/api/projects/larkspur/console/view?refresh=wait')).json());

/** A page whose window has just changed draws itself again a frame later. */
export const noSideways = (page: Page): Promise<void> =>
  expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBe(0);

export const go = (page: Page, hash: string): Promise<void> => page.evaluate((to) => { window.location.hash = to; }, hash);

export const action = (page: Page, name: string) => page.locator(`#panel button[data-action="${name}"]`);

/** Open the decision on one item, the way a person does: its station's flag, then its row in the pile. */
export async function decide(page: Page, ref: string): Promise<void> {
  const at = async () => {
    const project = (await live(page)).projects[0]!;
    if (project.faults?.refs.includes(ref)) return '[data-act="pile"][data-at="faults"]';
    const station = project.stations.find((s) => s.pile?.refs.includes(ref));
    return station && `[data-act="pile"][data-stage="${station.stage}"]`;
  };
  await expect.poll(at, { timeout: 30_000 }).toBeTruthy();
  await page.locator((await at())!).first().click();
  const row = page.locator(`#panel [data-do="jump"][data-ref="${ref}"]`);
  if (await row.count()) await row.click();
  await expect(page.locator('#panel header')).toContainText(ref);
  await expect(page.locator('#panel h1')).not.toBeEmpty();
}

/** The first picture may come before the store and the records are read. */
export const storeRead = (page: Page): Promise<void> => expect(page.locator('#waiting b')).toHaveText(/^[1-9]/, { timeout: 30_000 });

export interface Setup {
  store?: StoreSnapshot;
  pass?: ReturnType<typeof lastPass>;
  cards?: Scorecard[];
  /** The store configuration, where the usual one will not do. */
  config?: string;
  /** What the coordinator's state needs before the console starts. */
  seed?: (f: ConsoleFixture) => void | Promise<void>;
  /** Do not wait for something to wait on you: the store is empty or cannot be read. */
  quiet?: boolean;
  /** `inProcess` only: how the feed reads the coordinator, so a test can hold a read open. */
  feed?: Partial<FeedOptions>;
}

/** `agentsys ui` itself over an invented store. Anything the page logs as an error fails the test. */
export async function consoleOn(page: Page, run: (f: ConsoleFixture, url: string) => Promise<void>, setup: Setup = {}): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'console-page-'));
  const fixture = consoleFixture(root, setup.store ?? populatedStore(), setup.pass ?? lastPass('idle-empty', 'no runnable work'), setup.cards ?? [], setup.config);
  if (setup.seed) {
    process.env.AGENTSYS_STATE = fixture.state;
    try {
      await setup.seed(fixture);
    } finally {
      delete process.env.AGENTSYS_STATE;
    }
  }
  const { url, child } = await startConsole(fixture);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  try {
    await page.goto(url);
    await expect(page.locator('.line-head, .strip-head').first()).toBeAttached({ timeout: 30_000 });
    if (!setup.quiet) await storeRead(page);
    await run(fixture, url);
    expect(errors).toEqual([]);
  } finally {
    // The page goes on asking: a question a test passes on must not meet a server that has stopped.
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await stopConsole(child, root);
  }
}

/** The console over a fake runtime, so a decision can merge and a run can be stopped. */
export async function inProcess(run: (f: ConsoleFixture, url: string, fake: JourneyAdapter) => Promise<void>, setup: Setup = {}): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'console-page-'));
  const f = consoleFixture(root, setup.store ?? populatedStore(), setup.pass ?? lastPass('progress', 'shape 2/2 produced'), setup.cards ?? [], setup.config);
  process.env.AGENTSYS_STATE = f.state;
  const fake = new JourneyAdapter();
  const commands = createCoordinatorCommands(() => fake);
  const repo = new GitRepo(f.repo);
  const fileStore = new FileStore(f.storeFile);
  const consoleCommands = createConsoleCommands({
    target: await consoleTarget(repo, fileStore), store: fileStore, git: repo, coordinator: commands,
    mergeStage: (ref) => actOnStageItem({ repo, store: fileStore, commands: coordinatorCommands(() => fake) }, 'merge', ref),
  });
  // `agentsys ui` reads each store as it starts; in this process the test asks for that first read.
  await consoleCommands.view({ refresh: 'wait' });
  const server = await startUiServer({ repoRoots: [root], commands, feed: feedOver(f.repo, consoleCommands, setup.feed) });
  try {
    await setup.seed?.(f);
    await run(f, server.url, fake);
  } finally {
    await server.close();
    delete process.env.AGENTSYS_STATE;
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
