/** The map, the decision panel and the run panel, against the real server over an invented store. */
import { expect, test, type Page } from '@playwright/test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCoordinatorCommands, recoverUnsettled } from '../dist/commands.js';
import { createGrant } from '../dist/core/authority.js';
import { listRuns } from '../dist/core/run.js';
import { getScorecard } from '../dist/eval/scorecard.js';
import { createConsoleCommands } from '../dist/console/commands.js';
import { FileStore } from '../dist/console/file-store.js';
import { consoleTarget } from '../dist/console/service.js';
import { card, FIXTURE_SLUG } from '../dist/console/testkit.js';
import { GitRepo } from '../dist/loop/git.js';
import { actOnStageItem, coordinatorCommands } from '../dist/loop/pass.js';
import { fixtureRules } from '../dist/loop/testkit.js';
import { startUiServer } from '../dist/ui/server.js';
import type { StoreFile } from '../src/console/file-store.js';
import type { LivePicture } from '../src/console/live.js';
import { consoleFixture, feedOver, JourneyAdapter, journeyStore, lastPass, OPERATOR, populatedStore, startConsole, stopConsole, type ConsoleFixture } from './console-fixture.js';

const ACTOR = { kind: 'operator' as const, id: OPERATOR };
const stored = (f: ConsoleFixture): StoreFile => JSON.parse(readFileSync(f.storeFile, 'utf8')) as StoreFile;
const lastWrite = (f: ConsoleFixture) => stored(f).writes.at(-1);

/** `agentsys ui` itself over the populated store. Anything the page logs as an error fails the test. */
async function consoleOn(page: Page, run: (f: ConsoleFixture, url: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'console-lines-'));
  const fixture = consoleFixture(root, populatedStore(), lastPass('idle-empty', 'no runnable work'));
  const { url, child } = await startConsole(fixture);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  try {
    await page.goto(url);
    await expect(page.locator('.line-head')).toHaveCount(1);
    // The first picture may come before the store and the records are read.
    await expect(page.locator('#waiting b')).toHaveText(/^[1-9]/, { timeout: 20_000 });
    await run(fixture, url);
    expect(errors).toEqual([]);
  } finally {
    await stopConsole(child, root);
  }
}

const live = (page: Page): Promise<LivePicture> => page.evaluate(async () => (await fetch('/api/live')).json()) as Promise<LivePicture>;
const noSideways = async (page: Page): Promise<void> => {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBe(0);
};

/** Open the decision on one item, the way a person does: its station's flag, then its row in the pile. */
async function decide(page: Page, ref: string): Promise<void> {
  const at = async () => {
    const project = (await live(page)).projects[0]!;
    if (project.faults?.refs.includes(ref)) return '[data-act="pile"][data-at="faults"]';
    const station = project.stations.find((s) => s.pile?.refs.includes(ref));
    return station && `.flag[data-stage="${station.stage}"]`;
  };
  await expect.poll(at, { timeout: 30_000 }).toBeTruthy();
  await page.locator((await at())!).click();
  const row = page.locator(`#panel [data-do="jump"][data-ref="${ref}"]`);
  if (await row.count()) await row.click();
  await expect(page.locator('#panel header')).toContainText(ref);
}
const action = (page: Page, name: string) => page.locator(`#panel button[data-action="${name}"]`);

test.use({ viewport: { width: 1440, height: 900 } });

test('the map draws what the server says, at a desk and on a phone, and old addresses lead to it', async ({ page }) => {
  await consoleOn(page, async () => {
    const project = (await live(page)).projects[0]!;
    await expect(page.locator('#waiting b')).toHaveText(String(project.waiting.count));
    for (const station of project.stations.filter((s) => s.pile)) await expect(page.locator(`.flag[data-stage="${station.stage}"]`)).toBeVisible();
    await noSideways(page);

    await page.evaluate(() => { window.location.hash = 'inbox'; });
    await expect(page.locator('#panel header')).toContainText(project.waiting.oldestRef!);
    await page.keyboard.press('Escape');

    await page.setViewportSize({ width: 400, height: 860 });
    await expect(page.locator('.row-flag').first()).toBeVisible();
    await noSideways(page);
  });
});

test('keys alone go from the map to a finished decision, and a held Enter acts once', async ({ page }) => {
  await consoleOn(page, async (f) => {
    const tabTo = async (matches: () => Promise<boolean>): Promise<void> => {
      for (let i = 0; i < 60 && !(await matches()); i++) await page.keyboard.press('Tab');
      expect(await matches()).toBe(true);
    };
    // The shape pile holds twenty, so there is something to walk.
    await tabTo(() => page.evaluate(() => document.activeElement?.matches('.flag[data-stage="shape"]') ?? false));
    await page.keyboard.press('Enter');
    const title = page.locator('#panel h1');
    await expect(title).toBeFocused();
    const first = await title.textContent();
    await page.keyboard.press('j');
    await expect(title).not.toHaveText(first!);
    await page.keyboard.press('k');
    await expect(title).toHaveText(first!);
    await expect(page.locator('#panel button[data-action="close-not-planned"]')).toBeEnabled();
    await tabTo(() => page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset['action'] === 'close-not-planned'));
    const before = stored(f).writes.length;
    await page.keyboard.down('Enter');
    for (let i = 0; i < 4; i++) await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
    await expect.poll(() => stored(f).writes.length).toBe(before + 1);
    // The next item opens on its title, never on a button.
    await expect(title).not.toHaveText(first!);
    await expect(title).toBeFocused();
    expect(stored(f).writes.length).toBe(before + 1);
    await page.keyboard.press('Escape');
    await expect(page.locator('#panel')).toBeHidden();
  });
});

test('what changed under an open decision is refused on that item only, and an item that left offers nothing', async ({ page }) => {
  test.setTimeout(90_000);
  await consoleOn(page, async (f) => {
    const change = (number: number, edit: (issue: { title: string; body: string }) => void): void => {
      const file = stored(f);
      edit(file.issues.find((i) => i.number === number)!);
      writeFileSync(f.storeFile, JSON.stringify(file));
    };
    await decide(page, '#300');
    await expect(action(page, 'apply-shaped')).toBeEnabled();
    change(300, (issue) => { issue.body += '\nChanged since it was read.'; });
    await action(page, 'apply-shaped').click();
    await expect(page.locator('#panel .refusal')).toContainText('Action refused');
    // The store is read again behind the panel: the item no longer waits, stays on screen and has no button.
    await expect(page.locator('#panel')).toContainText('No longer waiting for you', { timeout: 30_000 });
    await expect(page.locator('#panel h1')).toContainText('Sync: when two devices');
    await expect(page.locator('#panel button[data-action]')).toHaveCount(0);
    expect(stored(f).writes).toEqual([]);

    await page.keyboard.press('Escape');
    await decide(page, '#301');
    await expect(action(page, 'apply-shaped')).toBeEnabled();
    await expect(page.locator('#panel .refusal')).toHaveCount(0);
  });
});

test('a server that cannot be reached is said so, decisions close, and the page recovers by itself', async ({ page }) => {
  test.setTimeout(90_000);
  await consoleOn(page, async () => {
    await decide(page, '#301');
    await expect(action(page, 'apply-shaped')).toBeEnabled();
    await page.route('**/api/live*', (route) => route.abort());
    await expect(page.getByText('Console not answering')).toBeVisible({ timeout: 30_000 });
    await expect(action(page, 'apply-shaped')).toBeDisabled();
    await page.unroute('**/api/live*');
    await expect(action(page, 'apply-shaped')).toBeEnabled({ timeout: 30_000 });
    await expect(page.getByText('Console not answering')).toBeHidden();
  });
});

/** The console over a fake runtime, so a decision can merge and a run can be stopped. */
async function inProcess(store: ReturnType<typeof populatedStore>, run: (f: ConsoleFixture, url: string, fake: JourneyAdapter) => Promise<void>, cards = [card('card_loop-shape-318-aa', { stage: 'shape', item: '#318', workType: 'chore', wrote: 'comment 1' })]): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'console-lines-'));
  const f = consoleFixture(root, store, lastPass('progress', 'shape 2/2 produced'), cards);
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
  const server = await startUiServer({ repoRoots: [root], commands, feed: feedOver(f.repo, consoleCommands) });
  try {
    await run(f, server.url, fake);
  } finally {
    await server.close();
    delete process.env.AGENTSYS_STATE;
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

test('every kind of decision goes through the command layer from the panel', async ({ page }) => {
  test.setTimeout(180_000);
  const { store, failingHead } = journeyStore();
  await inProcess(store, async (f, url, fake) => {
    fake.failing.add(failingHead);
    createGrant(ACTOR, {
      repos: [FIXTURE_SLUG], workClasses: ['loop-merge'], triggerSources: [`agentsys-loop:${FIXTURE_SLUG}`], actions: ['merge-dev', 'review'],
      runtimes: ['claude-local'], profiles: ['default'], perTask: { maxAttempts: 3, maxConcurrentRuns: 1, maxPaidCallUsd: 1 },
      aggregate: { maxDispatchesPerWindow: 20, windowHours: 24, maxConcurrentRuns: 1 }, reason: 'journey fixture',
    });
    await page.goto(url);
    const said = async (ref: string) => {
      await expect(page.locator('#panel .said, #said, [role="status"]').filter({ hasText: `${ref}:` }).first()).toBeAttached({ timeout: 30_000 });
      await page.keyboard.press('Escape');
    };

    // with an explicit verdict on the proposal's scorecard
    await decide(page, '#318');
    await page.locator('#panel .verdict summary').click();
    await page.locator('#panel select[name="verdict"]').selectOption('accepted');
    await page.locator('#panel input[name="reason"]').fill('a clean proposal');
    await action(page, 'apply-shaped').click();
    await said('#318');
    expect(lastWrite(f)).toMatchObject({ kind: 'add-labels', target: 318, detail: 'shaped' });
    expect(getScorecard('card_loop-shape-318-aa')?.feedback).toMatchObject({ verdict: 'accepted', by: OPERATOR, reason: 'a clean proposal' });

    await decide(page, '#301');
    await action(page, 'close-not-planned').click();
    await said('#301');
    expect(lastWrite(f)).toMatchObject({ kind: 'close', target: 301, detail: 'not planned' });

    // An auto grant needs an assessment of the queue as it is now.
    const rules = fixtureRules();
    const repo = new GitRepo(f.repo);
    const fileStore = new FileStore(f.storeFile);
    const assessment = rules.decide({ issues: await fileStore.listOpenIssues(), effortLabel: 'effort:backlog', dependencyStates: {}, devHead: await repo.revParse('origin/dev'), priorComment: null });
    await fileStore.createComment(640, `${rules.MARKER}\n${rules.renderFingerprint(assessment.fingerprint)}\n\n#623 is ready to grant.`);
    await decide(page, '#623');
    // The evidence may predate the assessment: the person asks for the store to be read again.
    const reread = page.locator('#panel [data-do="refresh"]');
    await expect(async () => {
      if (await action(page, 'apply-auto').isDisabled()) await reread.first().click();
      await expect(action(page, 'apply-auto')).toBeEnabled({ timeout: 2000 });
    }).toPass({ timeout: 60_000 });
    await action(page, 'apply-auto').click();
    await said('#623');
    expect(lastWrite(f)).toMatchObject({ kind: 'add-labels', target: 623, detail: 'auto' });

    await decide(page, '#660');
    await action(page, 'release-claim').click();
    await said('#660');
    expect(lastWrite(f)).toMatchObject({ kind: 'unassign', target: 660, detail: 'someone-else' });

    await decide(page, '#690');
    await action(page, 'dismiss-fault').click();
    await said('#690');
    expect(stored(f).writes.slice(-2).map((w) => w.kind)).toEqual(['comment', 'close']);

    await decide(page, '#652');
    await page.locator('#panel textarea[data-draft]').fill('Use the emulator fixture in tests/rules, not a live project.');
    await action(page, 'answer-escalation').click();
    await said('#652');
    const answered = stored(f).writes.slice(-2);
    expect(answered.map((w) => w.kind)).toEqual(['comment', 'remove-label']);
    expect(answered[0]!.detail).toContain('Use the emulator fixture');

    await decide(page, '#637');
    await action(page, 'close-completed').click();
    await said('#637');
    expect(lastWrite(f)).toMatchObject({ kind: 'close', target: 637, detail: 'completed' });

    // A pull request the loop would merge by itself has no flag: it is merged now from its card on the project,
    // through the merge stage, which runs check-pr and merges.
    const fromProject = async (ref: string) => {
      await page.locator('.project-link').click();
      await page.locator(`[data-key="card-${ref}"]`).click();
      await expect(page.locator('#panel header')).toContainText(ref);
    };
    await fromProject('PR #702');
    await action(page, 'merge').click();
    await said('PR #702');
    expect(lastWrite(f)).toMatchObject({ kind: 'merge', target: 702 });

    // a refusal is shown as the coordinator worded it, and nothing is merged
    await page.evaluate(() => { window.location.hash = 'map'; });
    await fromProject('PR #704');
    await action(page, 'merge').click();
    await expect(page.locator('#panel .refusal')).toContainText('check-pr did not pass', { timeout: 30_000 });
    expect(lastWrite(f)).toMatchObject({ kind: 'merge', target: 702 });
  });
});

test('pause a stage on the project, then stop a run from its panel and dispatch it again', async ({ page }) => {
  test.setTimeout(120_000);
  await inProcess(populatedStore(), async (f, url, fake) => {
    createGrant(ACTOR, {
      repos: [FIXTURE_SLUG], workClasses: ['loop-sweep'], triggerSources: [`agentsys-loop:${FIXTURE_SLUG}`], actions: ['author-changes', 'push-branch', 'open-pr'],
      runtimes: ['claude-local'], profiles: ['default'], perTask: { maxAttempts: 3, maxConcurrentRuns: 1, maxPaidCallUsd: 1 },
      aggregate: { maxDispatchesPerWindow: 20, windowHours: 24, maxConcurrentRuns: 1 }, reason: 'journey fixture',
    });
    await page.goto(url);
    await page.locator('.project-link').click();
    const pause = page.locator('.pj-pause[data-stage="shape"]').first();
    await pause.click();
    await page.locator('[data-do="pause"][data-stage="shape"]').click();
    await expect(pause).toHaveClass(/\bon\b/);
    await pause.click();
    await page.locator('[data-do="pause"][data-stage="shape"]').click();
    await expect(pause).not.toHaveClass(/\bon\b/);

    fake.block = true;
    const commands = createCoordinatorCommands(() => fake);
    const inFlight = commands.dispatch({
      taskId: 'loop-sweep-900', repo: FIXTURE_SLUG, workClass: 'loop-sweep', runtime: 'claude-local', profile: 'default',
      actions: ['author-changes', 'push-branch', 'open-pr'], prBase: 'dev', triggerSource: `agentsys-loop:${FIXTURE_SLUG}`,
      prompt: 'Invoke run-ticket for ticket 900.', repoPath: f.repo, settings: { model: 'model-sweep', effort: 'low' },
      estimate: { fiveHourPercent: 1, weeklyPercent: 1, basis: 'operator-bound', uncertaintyPercent: 1, detail: 'journey bound' }, entry: 'prompt',
    });
    await expect.poll(() => listRuns().find((r) => r.taskId === 'loop-sweep-900')?.status).toBe('running');
    const first = listRuns().find((r) => r.taskId === 'loop-sweep-900')!;
    await page.evaluate(() => { window.location.hash = 'map'; });
    await page.locator(`[data-act="run"][data-run="${first.id}"]`).first().click({ timeout: 30_000 });
    await page.locator('#panel [data-do="ask-stop"]').click();
    await page.locator('#panel [data-do="stop"]').click();
    expect((await inFlight).outcome.kind).toBe('checks-failed');
    expect(getScorecard('card_loop-sweep-900')?.stops).toEqual([expect.objectContaining({ runId: first.id, by: OPERATOR })]);
    await recoverUnsettled(undefined, () => fake);

    fake.block = false;
    await page.locator('#panel [data-do="redispatch"]').click({ timeout: 30_000 });
    await expect.poll(() => listRuns().filter((r) => r.taskId === 'loop-sweep-900').map((r) => r.status).sort()).toEqual(['checks-failed', 'completed']);
    expect(fake.dispatched.filter((d) => d.taskId === 'loop-sweep-900').map((d) => d.task)).toEqual(['Invoke run-ticket for ticket 900.', 'Invoke run-ticket for ticket 900.']);
  });
});
