/** The project, time, improve and More views and an item's record, against the real server over an invented store. */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCoordinatorCommands } from '../dist/commands.js';
import { createGrant } from '../dist/core/authority.js';
import { listRuns } from '../dist/core/run.js';
import { card, FIXTURE_SLUG } from '../dist/console/testkit.js';
import type { StoreFile } from '../src/console/file-store.js';
import type { HistoryPicture, LivePicture } from '../src/console/live.js';
import { consoleFixture, crowdedRuns, fixtureCards, gapAndRuns, JourneyAdapter, lastPass, OPERATOR, passesWithAGap, quickRuns, populatedStore, startConsole, stopConsole, type ConsoleFixture } from './console-fixture.js';

/** `agentsys ui` over the populated store, after `seed` has put what it needs into the coordinator's state. */
async function consoleOn(page: Page, run: (f: ConsoleFixture) => Promise<void>, seed?: (f: ConsoleFixture) => void | Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'console-views-'));
  const fixture = consoleFixture(root, populatedStore(), lastPass('progress', 'shape 2/2 produced'), fixtureCards());
  if (seed) {
    process.env.AGENTSYS_STATE = fixture.state;
    try {
      await seed(fixture);
    } finally {
      delete process.env.AGENTSYS_STATE;
    }
  }
  const { url, child } = await startConsole(fixture);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  try {
    await page.goto(url);
    await expect(page.locator('#waiting b')).toHaveText(/^[1-9]/, { timeout: 20_000 });
    await run(fixture);
    expect(errors).toEqual([]);
  } finally {
    await stopConsole(child, root);
  }
}

/** One finished loop run, so the views that draw runs have one to draw. */
async function oneRun(f: ConsoleFixture): Promise<void> {
  createGrant({ kind: 'operator', id: OPERATOR }, {
    repos: [FIXTURE_SLUG], workClasses: ['loop-sweep'], triggerSources: [`agentsys-loop:${FIXTURE_SLUG}`], actions: ['author-changes', 'push-branch', 'open-pr'],
    runtimes: ['claude-local'], profiles: ['default'], perTask: { maxAttempts: 3, maxConcurrentRuns: 1, maxPaidCallUsd: 1 },
    aggregate: { maxDispatchesPerWindow: 20, windowHours: 24, maxConcurrentRuns: 1 }, reason: 'views fixture',
  });
  await createCoordinatorCommands(() => new JourneyAdapter()).dispatch({
    taskId: 'loop-sweep-900', repo: FIXTURE_SLUG, workClass: 'loop-sweep', runtime: 'claude-local', profile: 'default',
    actions: ['author-changes', 'push-branch', 'open-pr'], prBase: 'dev', triggerSource: `agentsys-loop:${FIXTURE_SLUG}`,
    prompt: 'Invoke run-ticket for ticket 900.', repoPath: f.repo, settings: { model: 'model-sweep', effort: 'low' },
    estimate: { fiveHourPercent: 1, weeklyPercent: 1, basis: 'operator-bound', uncertaintyPercent: 1, detail: 'views bound' }, entry: 'prompt',
  });
  // A pass writes which stage and item a run served; this run was dispatched by hand, so the test records it.
  const run = listRuns().find((r) => r.taskId === 'loop-sweep-900')!;
  const scorecard = card('card_loop-sweep-900', { stage: 'sweep', item: '#636', workType: 'chore' }, { runIds: [run.id] });
  writeFileSync(join(f.state, 'scorecards', `${scorecard.id}.json`), JSON.stringify(scorecard));
}

const stored = (f: ConsoleFixture): StoreFile => JSON.parse(readFileSync(f.storeFile, 'utf8')) as StoreFile;
const go = (page: Page, hash: string) => page.evaluate((to) => { window.location.hash = to; }, hash);
const noSideways = async (page: Page): Promise<void> => {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBe(0);
};

test.use({ viewport: { width: 1440, height: 900 } });

test('a project shows its items at their stations, opens one, and a policy change becomes a pull request', async ({ page }) => {
  test.setTimeout(120_000);
  await consoleOn(page, async (f) => {
    await page.locator('.project-link').click();
    await expect(page.locator('[data-key="card-#300"]')).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('.pj-off-head')).toContainText('Off the line');
    await noSideways(page);

    await page.locator('[data-do="propose"][data-kind="stop-line"]').first().click();
    await page.getByLabel('Highest rung the loop may reach').fill('3');
    await page.getByRole('button', { name: 'Propose', exact: true }).click();
    await expect(page.locator('p.said', { hasText: /Opened PR #\d+/ })).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('#notices')).toContainText(/Opened PR #\d+: .* on larkspur/);
    expect(stored(f).writes.some((w) => w.kind === 'pull')).toBe(true);
    await page.keyboard.press('Escape');

    await page.locator('[data-key="card-#300"]').click();
    await expect(page.locator('#panel h1')).toContainText('Sync: when two devices');
  });
});

test('time and improve draw a recorded run, and a mark opens it', async ({ page }) => {
  test.setTimeout(120_000);
  await consoleOn(page, async () => {
    await go(page, 'time');
    const bar = page.locator('.t-run').first();
    await expect(bar).toBeVisible({ timeout: 20_000 });
    for (const range of ['3 h', '3 days', '2 weeks', '12 h']) {
      await page.getByRole('button', { name: range, exact: true }).click();
      await expect(page.locator('#time-view .t-ranges .spinner')).toHaveCount(0);
      await expect(page.locator('.t-run, .t-column').first()).toBeVisible();
    }
    await noSideways(page);
    // The keyboard reaches a bar and Enter opens its run.
    await bar.focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('#panel')).toContainText('model-sweep');
    await page.keyboard.press('Escape');

    await go(page, 'improve');
    const dot = page.locator('#improve-view [data-act="run"]').first();
    await expect(dot).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('#improve-view')).toContainText('too few to compare');
    await noSideways(page);
    await dot.click();
    await expect(page.locator('#panel')).toContainText('model-sweep');
  }, oneRun);
});

test('a redraw keeps the focus on what is still there when something before it goes away', async ({ page }) => {
  test.setTimeout(120_000);
  let gone = false;
  await consoleOn(page, async () => {
    await page.route('**/api/live*', async (route) => {
      const picture = await (await route.fetch({ url: route.request().url().split('?')[0]! })).json() as LivePicture;
      const shape = picture.projects[0]!.stations.find((st) => st.stage === 'shape')!;
      if (gone) Object.assign(shape, { pile: undefined, runs: [] });
      await route.fulfill({ json: { ...picture, revision: String(Math.random()) } });
    });
    await page.route('**/api/history*', async (route) => {
      const history = await (await route.fetch()).json() as HistoryPicture;
      if (gone) for (const project of history.projects) project.passes = [];
      await route.fulfill({ json: history });
    });
    const keeps = async (target: Locator, sibling: Locator, opens: string): Promise<void> => {
      gone = false;
      await expect(sibling).toHaveCount(1, { timeout: 20_000 });
      await target.focus();
      gone = true;
      await expect(sibling).toHaveCount(0, { timeout: 20_000 });
      await expect(target).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(page.locator('#panel')).toContainText(opens);
      await page.keyboard.press('Escape');
    };
    const flag = (stage: string): Locator => page.locator(`#map [data-act="pile"][data-stage="${stage}"]`);
    await keeps(page.locator('#map .cap[data-run="run_going"]'), page.locator('#map .cap[data-run="run_early"]'), 'model-sweep');
    await keeps(flag('assess'), flag('shape'), '#623');
    await go(page, 'time');
    await keeps(page.locator('#time-view .t-run[data-run="run_done"]'), page.locator('#time-view .t-gap'), 'model-sweep');

    // The same of any redraw: an element that changes places, and a text field with its selection.
    const kept = await page.evaluate(async () => {
      const { patch, h } = await import(new URL('/draw.js', location.href).href) as { patch: (parent: Element, ...next: unknown[]) => void; h: (tag: string, attrs?: object) => HTMLElement };
      const box = document.body.appendChild(h('div'));
      const field = (): HTMLElement => h('input', { 'data-key': 'field' });
      const other = (): HTMLElement => h('button', { 'data-key': 'other' });
      patch(box, h('i'), h('i'), other(), field());
      const input = box.querySelector('input')!;
      input.value = 'larkspur';
      input.focus();
      input.setSelectionRange(2, 5);
      patch(box, h('i'), field(), other());
      const result = { focused: document.activeElement === input, selected: [input.selectionStart, input.selectionEnd], order: [...box.children].map((c) => c.tagName) };
      box.remove();
      return result;
    });
    expect(kept).toEqual({ focused: true, selected: [2, 5], order: ['I', 'INPUT', 'BUTTON'] });
  }, gapAndRuns);
});

test('time hatches a gap between recorded passes only, and says why a project has none', async ({ page }) => {
  await consoleOn(page, async () => {
    await go(page, 'time');
    await page.getByRole('button', { name: '12 h', exact: true }).click();
    await expect(page.locator('.t-unarmed')).toHaveText('loop not armed');
    await expect(page.locator('.t-gap')).toHaveCount(0);
  });
  await consoleOn(page, async () => {
    await go(page, 'time');
    await page.getByRole('button', { name: '12 h', exact: true }).click();
    // Nine hours before the first pass are in the range, and only the hole between passes is hatched.
    await expect(page.locator('.t-gap')).toHaveCount(1);
    await expect(page.locator('.t-unarmed')).toHaveCount(0);
  }, passesWithAGap);
});

test('time draws more runs at once than its rows hold as columns, not as bars over one another', async ({ page }) => {
  await consoleOn(page, async () => {
    await go(page, 'time');
    await page.getByRole('button', { name: '12 h', exact: true }).click();
    await expect(page.locator('#time-view .t-column').first()).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('#time-view .t-run')).toHaveCount(0);
  }, crowdedRuns);
});

/** Forty runs that ended with nothing to confirm them, one of them stopped by the operator: none waits for anyone. */
function unconfirmedRuns(f: ConsoleFixture): void {
  crowdedRuns(f);
  mkdirSync(join(f.state, 'scorecards'), { recursive: true });
  writeFileSync(join(f.state, 'scorecards', 'card_stopped.json'), JSON.stringify(card('card_stopped', { stage: 'sweep', item: '#636', workType: 'chore' },
    { repo: FIXTURE_SLUG, runIds: ['run_crowd_0'], stops: [{ runId: 'run_crowd_0', by: OPERATOR, at: new Date().toISOString() }] })));
}

test('time paints amber only what waits for you: a run not confirmed or stopped is not in trouble', async ({ page }) => {
  await consoleOn(page, async () => {
    await go(page, 'time');
    await page.getByRole('button', { name: '12 h', exact: true }).click();
    const view = page.locator('#time-view');
    await expect(view.locator('.t-column').first()).toBeVisible({ timeout: 20_000 });
    await expect(view.locator('.t-column .trouble')).toHaveCount(0);
    await expect(view.locator('.t-column[aria-label*="in trouble"]')).toHaveCount(0);
    // In a column they look as their bars do, not as confirmed ones.
    await expect(view.locator('.t-column .unconfirmed').first()).toBeAttached();
    await expect(view.locator('.t-column .stopped')).toHaveCount(1);
    await expect(view.locator('.t-column .done')).toHaveCount(0);
    await view.getByRole('button', { name: 'only trouble' }).click();
    await expect(view.locator('.t-column, .t-run')).toHaveCount(0);
    await expect(view).toContainText('No run shown is lost or of unknown end');
  }, unconfirmedRuns);
});

test('improve draws a column too tall for marks as a bar of one slice per run, and lists the settings run too few times', async ({ page }) => {
  await consoleOn(page, async () => {
    // A setting with more runs than are sent says how many of how many.
    await page.route('**/api/improve', async (route) => {
      const picture = await (await route.fetch()).json() as { projects: Array<{ stages: Array<{ variants: Array<{ model: string; total?: number }> }> }> };
      for (const variant of picture.projects.flatMap((p) => p.stages.flatMap((st) => st.variants))) if (variant.model === 'model-quick') variant.total = 214;
      await route.fulfill({ json: picture });
    });
    await go(page, 'improve');
    const stage = page.locator('#improve-view .imp-stage').first();
    const bars = stage.locator('.variant:not(.few)');
    await expect(bars.locator('[data-dot]')).toHaveCount(12, { timeout: 20_000 });
    await expect(bars.locator('.variant-runs')).toHaveText('12 of 214 runs');
    // All twelve are there, equally high, and together as high as the plot: nothing is left out or counted aside.
    const slices = await bars.locator('[data-dot] .halo').evaluateAll((rects) => rects.map((r) => Number(r.getAttribute('height'))));
    expect(new Set(slices).size).toBe(1);
    expect(slices[0]! * 12).toBeCloseTo(56);
    await expect(page.locator('#improve-view')).not.toContainText('+');
    const median = await bars.locator('svg.plot').evaluate((svg) => [...svg.children].findIndex((c) => c.matches('.median')) < [...svg.children].findIndex((c) => c.querySelector('.seg') || c.matches('.seg')));
    expect(median).toBe(true);
    await expect(stage.locator('.imp-few')).toContainText('model-rare');
    await expect(stage.locator('.imp-few')).not.toContainText('model-quick');
    await expect(stage.locator('.counts li')).toHaveCount(1);
    await expect(stage.getByText('no verdict from you yet')).toHaveCount(1);
    await expect(page.locator('#improve-view')).not.toContainText('you said 0');
    await bars.locator('[data-dot][tabindex="0"]').focus();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await expect(page.locator('#panel')).toContainText('model-quick');
  }, quickRuns);
});

test('More keeps the coordinator’s controls: a grant is made and revoked, and any item’s record is found', async ({ page }) => {
  test.setTimeout(120_000);
  await consoleOn(page, async () => {
    for (const [hash, heading] of [['more/start', 'Start something'], ['more/limits', 'Required checks'], ['more/records', 'Loop runs'], ['more/permissions', 'Standing grants']]) {
      await go(page, hash!);
      await expect(page.getByRole('heading', { name: heading })).toBeVisible();
      await noSideways(page);
    }
    await go(page, 'more/start');
    const card = (key: string) => page.locator(`.more-body > [data-key="${key}"]`).boundingBox();
    const [start, started, jobs] = [await card('start'), await card('operations'), await card('jobs')];
    expect(started!.y).toBe(start!.y);
    expect(jobs!.width).toBeGreaterThan(start!.width * 1.9);
    await go(page, 'more/permissions');
    await page.getByRole('button', { name: 'Create a grant' }).click();
    const fill = async (label: string, value: string) => page.getByLabel(label).fill(value);
    await fill('Repositories (comma-separated)', FIXTURE_SLUG);
    await fill('Classes (comma-separated)', 'ci-repair');
    await fill('Trigger sources (comma-separated)', 'github');
    await fill('Actions (comma-separated)', 'author-changes');
    await fill('Runtimes (comma-separated)', 'claude-local');
    await fill('Profiles (comma-separated)', 'default');
    await fill('Max dispatches', '2');
    await fill('Reason', 'from the browser test');
    // A poll in between keeps what was typed.
    await page.waitForTimeout(2500);
    await page.getByRole('button', { name: 'Create grant', exact: true }).click();
    await expect(page.locator('.grant')).toContainText('ci-repair');
    await page.locator('.grant').getByRole('button', { name: 'Revoke' }).click();
    await page.locator('.grant').getByLabel('Reason').fill('done with it');
    await page.getByRole('button', { name: 'Revoke the grant' }).click();
    await expect(page.locator('.grant')).toContainText('Revoked');

    await go(page, 'more/records');
    await page.getByPlaceholder(/Find an item/).fill('PR #679');
    await page.locator('[data-key="find-larkspur-PR #679"]').click();
    await expect(page.locator('#panel h1')).toContainText('fix(sync)');
  });
});
