/** What the page says of something it asked for: it claims no more than it was told. */
import { expect, test, type Page, type Route } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { createCoordinatorCommands } from '../dist/commands.js';
import { createGrant, revokeGrant } from '../dist/core/authority.js';
import { listRuns } from '../dist/core/run.js';
import { FIXTURE_SLUG } from '../dist/console/testkit.js';
import { JourneyAdapter, OPERATOR, runRecord, type ConsoleFixture } from './console-fixture.js';
import { action, consoleOn, decide, go, inProcess, stored } from './console-page.js';

const ACTOR = { kind: 'operator' as const, id: OPERATOR };

test.use({ viewport: { width: 1280, height: 800 } });

/** The server does what was asked, and its answer never arrives. */
const answerLost = async (route: Route): Promise<void> => {
  await route.fetch();
  await route.abort();
};

test('an answer that is lost leaves it not known, and only a refusal says nothing changed', async ({ page }) => {
  test.setTimeout(90_000);
  await consoleOn(page, async (f) => {
    await page.route('**/console/actions', answerLost);
    await decide(page, '#301');
    await action(page, 'apply-shaped').click();
    const refusal = page.locator('#panel .refusal');
    await expect(refusal).toContainText('Not known whether this happened');
    expect(stored(f).writes.map((w) => [w.kind, w.target])).toEqual([['add-labels', 301]]);
    await expect(page.locator('#notices')).toContainText('Not known whether this happened');
    await expect(page.locator('#notices')).not.toContainText('failed');
    await expect(page.locator('body')).not.toContainText('nothing changed');
    await expect(page.locator('body')).not.toContainText('Action refused');
    await expect(page.locator('#panel button[data-action]')).toHaveCount(0);
    // The item leaves the pile, and what is not known is still said.
    await expect(page.locator('#panel')).toContainText('No longer waiting for you', { timeout: 30_000 });
    await expect(refusal).toContainText('Not known whether this happened');
    await refusal.locator('[data-do="refresh"]').click();
    await expect(refusal).toHaveCount(0);

    // An answer that may be posted is never called unsent.
    await page.keyboard.press('Escape');
    await decide(page, '#652');
    await page.locator('#panel textarea[data-draft]').fill('Use the emulator fixture.');
    await action(page, 'answer-escalation').click();
    await expect(page.locator('#panel')).toContainText('No longer waiting for you', { timeout: 30_000 });
    await expect(page.locator('#panel')).toContainText('Not known whether your answer was posted');
    await expect(page.locator('#panel')).not.toContainText('Your answer is not sent');
    await page.unroute('**/console/actions');

    // No grant covers the merge, so the server refuses before anything is merged.
    await page.keyboard.press('Escape');
    // It stands ready to merge, in no pile: it is opened from the project's line.
    await page.locator('.project-link').click();
    await page.locator('[data-key="card-PR #702"]').click();
    await action(page, 'merge').click();
    await expect(page.locator('#panel .refusal')).toContainText('Action refused · nothing was merged');

    // Any other write is told the same way.
    await page.keyboard.press('Escape');
    await page.route('**/console/stages/**', answerLost);
    await page.locator('.pj-pause[data-stage="shape"]').first().click();
    await page.locator('[data-do="pause-yes"]').click();
    await expect(page.locator('#notices')).toContainText('Not known whether this happened: Pause shape on larkspur');
  });
});

test('a stop whose answer cannot be read is not offered again before the run is read', async ({ page }) => {
  test.setTimeout(90_000);
  const seed = (f: ConsoleFixture): void => runRecord(f, 'run_going', { stage: 'sweep', item: '#200' }, Date.now() - 600_000, 'model-sweep',
    { status: 'running', dispatchOwner: { host: 'elsewhere', pid: process.pid } });
  await consoleOn(page, async () => {
    await page.route('**/console/runs/*/stop', (route) => route.fulfill({ status: 200, body: '<html>cut' }));
    await page.locator('[data-act="run"][data-run="run_going"]').first().click({ force: true });
    await page.locator('#panel [data-do="ask-stop"]').click();
    await page.locator('#panel [data-do="stop"]').click();
    await expect(page.locator('#panel .refusal')).toContainText('Not known whether this happened');
    await expect(page.locator('#notices')).not.toContainText('Stopped run_going');
    await expect(page.locator('#panel')).not.toContainText('nothing changed');
    await expect(page.locator('#panel [data-do="ask-stop"]')).toHaveCount(0);
    await page.locator('#panel [data-do="reread"]').click();
    await expect(page.locator('#panel .refusal')).toHaveCount(0);

    // No process of this run is on this machine: the server refuses before it signals.
    await page.unroute('**/console/runs/*/stop');
    await page.locator('#panel [data-do="ask-stop"]').click();
    await page.locator('#panel [data-do="stop"]').click();
    await expect(page.locator('#panel .refusal')).toContainText('Refused, nothing changed');
  }, { seed });
});
/** One finished run under a grant, opened from the time view. */
async function finishedRun(page: Page, f: ConsoleFixture, url: string, fake: JourneyAdapter): Promise<{ run: string; grant: string }> {
  const grant = createGrant(ACTOR, {
    repos: [FIXTURE_SLUG], workClasses: ['loop-sweep'], triggerSources: [`agentsys-loop:${FIXTURE_SLUG}`], actions: ['author-changes', 'push-branch', 'open-pr'],
    runtimes: ['claude-local'], profiles: ['default'], perTask: { maxAttempts: 3, maxConcurrentRuns: 1, maxPaidCallUsd: 1 },
    aggregate: { maxDispatchesPerWindow: 20, windowHours: 24, maxConcurrentRuns: 1 }, reason: 'outcomes fixture',
  });
  await createCoordinatorCommands(() => fake).dispatch({
    taskId: 'loop-sweep-900', repo: FIXTURE_SLUG, workClass: 'loop-sweep', runtime: 'claude-local', profile: 'default',
    actions: ['author-changes', 'push-branch', 'open-pr'], prBase: 'dev', triggerSource: `agentsys-loop:${FIXTURE_SLUG}`,
    prompt: 'Invoke run-ticket for ticket 900.', repoPath: f.repo, settings: { model: 'model-sweep', effort: 'low' },
    estimate: { fiveHourPercent: 1, weeklyPercent: 1, basis: 'operator-bound', uncertaintyPercent: 1, detail: 'outcomes bound' }, entry: 'prompt',
  });
  const run = listRuns().find((r) => r.taskId === 'loop-sweep-900')!.id;
  await page.goto(url);
  await expect(page.locator('.line-head, .strip-head').first()).toBeAttached({ timeout: 30_000 });
  await go(page, 'time');
  const bar = page.locator(`#time-view .t-run[data-run="${run}"]`);
  await expect(bar).toBeVisible({ timeout: 30_000 });
  await bar.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#panel [data-do="redispatch"]')).toBeEnabled({ timeout: 30_000 });
  return { run, grant: grant.id };
}

test('a re-dispatch that is refused says so, and never that it was dispatched', async ({ page }) => {
  test.setTimeout(90_000);
  await inProcess(async (f, url, fake) => {
    const { run, grant } = await finishedRun(page, f, url, fake);
    revokeGrant(ACTOR, grant, 'withdrawn in the test');
    await page.locator('#panel [data-do="redispatch"]').click();
    await expect(page.locator('#notices')).toContainText(`Asked to dispatch ${run} again`);
    const bad = page.locator('#notices [role="alert"]');
    await expect(bad).toContainText(`Dispatching ${run} again: `);
    await expect(bad).toContainText('Next: ');
    await expect(bad).toContainText('No runtime was started');
    await expect(page.locator('#panel .refusal')).toContainText(`Dispatching ${run} again: `);
    await expect(page.locator('#notices')).not.toContainText('Dispatched');
    await expect(page.locator('#panel')).not.toContainText('Dispatched');
    expect(fake.dispatched).toHaveLength(1);
  });
});

test('a poll that fails is not a failed dispatch: it is asked again until the end is known', async ({ page }) => {
  test.setTimeout(90_000);
  await inProcess(async (f, url, fake) => {
    const { run } = await finishedRun(page, f, url, fake);
    let dropped = 0;
    await page.route('**/api/operations/*', (route) => (dropped++ < 2 ? route.abort() : route.continue()));
    await page.locator('#panel [data-do="redispatch"]').click();
    // While its end is not known it is not asked for a second time.
    await expect(page.locator('#panel [data-key="again"]')).toContainText('Asked to dispatch this run again');
    await expect(page.locator('#panel [data-do="redispatch"]')).toHaveCount(0);
    // The panel is closed: the page goes on asking.
    await page.keyboard.press('Escape');
    await expect(page.locator('#notices')).toContainText(`Dispatched ${run} again`, { timeout: 30_000 });
    await expect(page.locator('#notices')).not.toContainText('failed');
    expect(dropped).toBeGreaterThan(2);

    // More's list of what was started here goes by the same rule.
    dropped = 0;
    await go(page, 'more/start');
    await page.getByRole('button', { name: 'Recover unsettled work' }).click();
    const started = page.locator('[data-key="operations"] li', { has: page.locator('b', { hasText: 'recover' }) });
    await expect(started).toContainText('Completed', { timeout: 30_000 });
    await expect(page.locator('#notices')).not.toContainText('failed');
    expect(dropped).toBeGreaterThan(2);
  });
});

test('a console that no longer knows of a dispatch leaves it not known what became of it', async ({ page }) => {
  test.setTimeout(90_000);
  await inProcess(async (f, url, fake) => {
    const { run } = await finishedRun(page, f, url, fake);
    await page.route('**/api/operations/*', (route) => route.fulfill({ status: 404, json: { ok: false, error: { code: 'not-found', message: 'No UI operation with that id.' } } }));
    await page.locator('#panel [data-do="redispatch"]').click();
    await expect(page.locator('#notices [role="alert"]')).toContainText(`Not known what became of dispatching ${run} again`);
    await expect(page.locator('#panel .refusal')).toContainText('Not known what became of');

    // An operation that failed may have started a run before it did: only the error is claimed.
    await page.unroute('**/api/operations/*');
    await page.route('**/api/operations/*', (route) => route.fulfill({ json: { id: 'op_x', kind: 'dispatch', state: 'failed', error: 'whether it happened is not known' } }));
    await page.locator('#panel [data-do="redispatch"]').click();
    await expect(page.locator('#panel .refusal')).toContainText(`Dispatching ${run} again ended in an error: whether it happened is not known`);
  });
});

/** A run on #300 that kept one file saying `words`. */
function kept(f: ConsoleFixture, id: string, ago: number, words: string): void {
  const ended = new Date(Date.now() - ago + 1000).toISOString();
  runRecord(f, id, { stage: 'sweep', item: '#300' }, Date.now() - ago, 'model-sweep', { status: 'completed', endedAt: ended });
  mkdirSync(join(f.state, 'evidence', id), { recursive: true });
  writeFileSync(join(f.state, 'evidence', id, 'stdout.txt'), words);
}

test('a record shows the newest run’s own files, and a list that was not read is not called empty', async ({ page }) => {
  test.setTimeout(120_000);
  await consoleOn(page, async (f) => {
    await page.route('**/api/evidence/runs/run_older', (route) => route.fulfill({ status: 503, json: { ok: false, error: { message: 'INVENTED disk is away' } } }));
    await decide(page, '#300');
    await page.locator('#panel [data-do="record"]').click();
    const files = page.locator('#panel section[data-key="files"]');
    await expect(files.getByRole('alert')).toContainText('could not be read: INVENTED disk is away');
    await expect(files).not.toContainText('left no file');
    await page.unroute('**/api/evidence/runs/run_older');
    await files.getByRole('button', { name: 'Try again' }).click();
    await files.getByRole('button', { name: /stdout\.txt/ }).click();
    await expect(files.locator('pre')).toHaveText('OLDER output');

    kept(f, 'run_newer', 30_000, 'NEWER output');
    await expect(page.locator('#panel section[data-key="attempts"]')).toContainText('run_newer', { timeout: 60_000 });
    await expect(files.locator('pre')).toHaveCount(0);
    await files.getByRole('button', { name: /stdout\.txt/ }).click();
    await expect(files.locator('pre')).toHaveText('NEWER output');
  }, { seed: (f) => kept(f, 'run_older', 600_000, 'OLDER output') });
});

test('a run that ended at no recorded time has no duration, and is not over the usual one', async ({ page }) => {
  const seed = (f: ConsoleFixture): void => {
    const started = Date.now() - 3_600_000;
    for (let i = 0; i < 3; i++) {
      runRecord(f, `run_past${i}`, { stage: 'sweep', item: '#636' }, started - 60_000, 'model-sweep', { status: 'completed', endedAt: new Date(started - 59_000).toISOString() });
    }
    runRecord(f, 'run_untimed', { stage: 'sweep', item: '#200' }, started, 'model-sweep', { status: 'completed' });
  };
  await consoleOn(page, async () => {
    await go(page, 'time');
    await page.locator('#time-view .t-run[data-run="run_untimed"]').focus({ timeout: 30_000 });
    await page.keyboard.press('Enter');
    await expect(page.locator('#panel .elapsed strong')).toHaveText('duration unknown');
    await expect(page.locator('#panel')).not.toContainText('over usual');
    await expect(page.locator('#panel .timeline')).toHaveCount(0);
  }, { seed });
});

test('with the console not answering, no bar or capsule still says a run is going on', async ({ page }) => {
  test.setTimeout(90_000);
  const seed = (f: ConsoleFixture): void => runRecord(f, 'run_going', { stage: 'sweep', item: '#200' }, Date.now() - 600_000, 'model-sweep',
    { status: 'running', dispatchOwner: { host: hostname(), pid: process.pid } });
  await consoleOn(page, async () => {
    const band = page.locator('#band .past[data-run="run_going"]');
    const bar = page.locator('#time-view .t-run[data-run="run_going"]');
    await expect(band).toHaveAttribute('data-tip', /· running$/, { timeout: 30_000 });
    await go(page, 'time');
    await expect(bar).toHaveAttribute('data-tip', /· running ·/, { timeout: 30_000 });
    await page.route('**/api/**', (route) => route.abort());
    await expect(page.locator('#offline')).toBeVisible({ timeout: 40_000 });
    await expect(bar).toHaveClass(/\bold\b/);
    await expect(bar).toHaveAttribute('data-tip', /running as last read/);
    await go(page, 'map');
    await expect(band).toHaveClass(/\bold\b/);
    await expect(band).toHaveAttribute('data-tip', /running as last read/);
    await expect(page.locator('#map .cap[data-run="run_going"]')).toHaveClass(/\bold\b/);
  }, { seed });
});
