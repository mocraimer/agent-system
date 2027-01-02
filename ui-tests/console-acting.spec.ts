/** What the operator sees while the store moves under an open page: nothing they click may mean something else. */
import { expect, test } from '@playwright/test';
import { action, consoleOn, decide, reread, rewrite, stored } from './console-page.js';

test.use({ viewport: { width: 1280, height: 800 } });

test('a click carries the token of what is on screen: a changed item is refused, read again and then acted on', async ({ page }) => {
  test.setTimeout(90_000);
  await consoleOn(page, async (f) => {
    await decide(page, '#301');
    await expect(action(page, 'apply-shaped')).toBeEnabled();
    // The page hears of nothing; the server reads the change, as it does for another tab or a later request.
    await page.route('**/api/live*', (route) => route.abort());
    rewrite(f, (file) => { file.issues.find((i) => i.number === 301)!.title = 'Retitled since the panel was painted'; });
    await reread(page);
    await action(page, 'apply-shaped').click();
    await expect(page.locator('#panel .refusal')).toContainText('changed since Inspect');
    await expect(page.locator('#panel .refusal')).toContainText('Action refused · nothing changed');
    expect(stored(f).writes).toEqual([]);
    await page.unroute('**/api/live*');

    // A refusal belongs to its item: the next one has none, and it is still there on the way back.
    await page.keyboard.press('j');
    await expect(page.locator('#panel .refusal')).toHaveCount(0);
    await page.keyboard.press('k');
    await expect(page.locator('#panel .refusal')).toContainText('Action refused');

    await page.locator('#panel .refusal [data-do="refresh"]').click();
    await expect(page.locator('#panel h1')).toContainText('Retitled since the panel was painted');
    await action(page, 'apply-shaped').click();
    await expect(page.locator('#notices')).toContainText('Approved #301');
    // The next item is read and can be decided at once.
    await expect(page.locator('#panel button[data-action="close-not-planned"]')).toBeEnabled();
  });
});

test('what changed under an open decision is refused on that item only, and an item that left offers nothing', async ({ page }) => {
  test.setTimeout(90_000);
  await consoleOn(page, async (f) => {
    await decide(page, '#300');
    await expect(action(page, 'apply-shaped')).toBeEnabled();
    rewrite(f, (file) => { file.issues.find((i) => i.number === 300)!.body += '\nChanged since it was read.'; });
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

test('an answer half typed survives the polls and the store reads, and is what gets posted', async ({ page }) => {
  test.setTimeout(90_000);
  await consoleOn(page, async (f) => {
    await decide(page, '#652');
    const answer = page.locator('#panel textarea[data-draft]');
    await answer.fill('Use the emulator fixture in tests/rules, not a live project.');
    rewrite(f, (file) => { file.issues.find((i) => i.number === 301)!.title = 'Retitled while the answer was typed'; });
    await reread(page);
    await expect(page.locator('#panel')).toBeVisible();
    await expect(answer).toHaveValue('Use the emulator fixture in tests/rules, not a live project.');
    await expect(answer).toBeFocused();
    const request = page.waitForRequest((r) => r.url().endsWith('/console/actions'));
    await action(page, 'answer-escalation').click();
    expect((await request).postDataJSON()).toMatchObject({ ref: '#652', action: 'answer-escalation', text: 'Use the emulator fixture in tests/rules, not a live project.' });
    await expect(page.locator('#notices')).toContainText('Answered #652');
  });
});
