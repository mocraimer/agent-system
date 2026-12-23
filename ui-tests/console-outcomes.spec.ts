/** What the page says of something it asked for: it claims no more than it was told. */
import { expect, test, type Route } from '@playwright/test';
import { runRecord, type ConsoleFixture } from './console-fixture.js';
import { action, consoleOn, decide, stored } from './console-page.js';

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
