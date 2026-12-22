/** The map and the keys that lead from it to a decision, against the real server over an invented store. */
import { expect, test } from '@playwright/test';
import { oldRuns } from './console-fixture.js';
import { consoleOn, go, inProcess, live, noSideways, stored } from './console-page.js';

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

test('what is going on keeps its capsule, and runs nobody knows the end of share one mark below it', async ({ page }) => {
  test.setTimeout(90_000);
  await consoleOn(page, async () => {
    // One sweep going on and six whose end nobody knows: the capsule, and one mark under it.
    const going = page.locator('#map [data-act="run"][data-run="run_going"]');
    const mark = page.locator('#map .fold-runs[data-stage="sweep"]');
    await expect(going).toBeVisible();
    await expect(mark).toHaveText('6 end unknown');
    expect((await mark.boundingBox())!.y).toBeGreaterThan((await going.boundingBox())!.y);
    await expect(page.locator('#map [data-act="run"]')).toHaveCount(1);
    await expect(page.locator('#map .fold-runs[data-stage="review"]')).toHaveText('2 lost');
    await expect(page.locator('#map .fold-runs[data-stage="other"]')).toHaveText('8 end unknown');
    // Nothing is armed to run here, and the line says so by itself.
    await expect(page.locator('#map g.unarmed').first()).toBeAttached();

    await mark.click();
    const rows = page.locator('#pop [aria-label="6 end unknown"] .pop-run');
    await expect(rows).toHaveCount(6);
    await expect(rows.first()).toContainText('40d ago');
    await rows.first().click();
    await expect(page.locator('#panel .elapsed')).toContainText('40d ago');
    await expect(page.locator('#panel .elapsed')).toContainText('ended, nobody knows how');
    await page.keyboard.press('Escape');

    await page.locator('#map .fold-runs[data-stage="other"]').click();
    await expect(page.locator('#pop .pop-run')).toHaveCount(8);
    await page.keyboard.press('Escape');

    await page.locator('.project-link').click();
    await expect(page.locator('#project-view [data-run="run_going"]')).toBeVisible();
    await expect(page.locator('#project-view .fold-runs[data-stage="sweep"]')).toHaveText('6 end unknown');
    await expect(page.locator('#project-view .fold-runs[data-stage="other"]')).toHaveText('8 end unknown');

    await go(page, 'map');
    await page.setViewportSize({ width: 400, height: 860 });
    await expect(page.locator('#map .stop-row [data-run="run_going"]')).toBeVisible();
    await expect(page.locator('#map .stop-row .fold-runs[data-stage="sweep"]')).toHaveText('6 end unknown');
    await noSideways(page);
  }, { seed: oldRuns });
});

test('records still being read are drawn as being read, not as none', async ({ page }) => {
  let done = (): void => {};
  const records = (): Promise<{ runs: []; scorecards: [] }> => new Promise((resolve) => { done = () => resolve({ runs: [], scorecards: [] }); });
  await inProcess(async (_, url) => {
    try {
      await page.goto(url);
      await expect(page.locator('#map')).toContainText('reading records');
      await expect(page.locator('#map .name-row .spinner')).toBeVisible();
      await expect(page.locator('#map g.unread').first()).toBeAttached();
      await expect(page.locator('#map')).not.toContainText('all quiet');
    } finally {
      done();
    }
  }, { feed: { records } });
});

test('usage windows not read yet are drawn as being read, not as none', async ({ page }) => {
  await consoleOn(page, async () => {
    await page.route('**/api/live*', async (route) => {
      const answer = await route.fetch();
      await route.fulfill({ response: answer, json: { ...await answer.json() as object, windows: [], windowsReading: true } });
    });
    await page.reload();
    await expect(page.getByRole('status', { name: 'Reading the subscription windows' })).toBeVisible();
    await expect(page.locator('#rail')).not.toContainText('%');
  });
});
