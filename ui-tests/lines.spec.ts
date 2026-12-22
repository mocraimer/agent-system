/** The map and the keys that lead from it to a decision, against the real server over an invented store. */
import { expect, test } from '@playwright/test';
import { consoleOn, live, noSideways, stored } from './console-page.js';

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
