/** The map and the keys that lead from it to a decision, against the real server over an invented store. */
import { expect, test, type Page } from '@playwright/test';
import type { LivePicture } from '../src/console/live.js';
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
    // Its number stands there until the record is read.
    await expect(title).not.toHaveText(/^#\d+$/);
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
    await expect(page.locator('#panel .elapsed')).toContainText('end unknown');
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
  // Every read is held until the end: the feed asks again, and so does the history.
  const held: Array<() => void> = [];
  let open = false;
  const records = (): Promise<{ runs: []; scorecards: [] }> => new Promise((resolve) => {
    const answer = (): void => resolve({ runs: [], scorecards: [] });
    if (open) answer();
    else held.push(answer);
  });
  await inProcess(async (_, url) => {
    try {
      await page.goto(url);
      await expect(page.locator('#map .loop-line')).toContainText('reading records');
      await expect(page.locator('#map .name-row .spinner')).toBeVisible();
      await expect(page.locator('#map g.unread').first()).toBeAttached();
      await expect(page.locator('#map')).not.toContainText('all quiet');
      // Nothing that follows from the runs is said before they are read.
      await expect(page.locator('#main')).not.toContainText(/next pass|pass due|pass running|idle|no runs|all quiet/i);
      await page.locator('.project-link').click();
      await expect(page.locator('#project-view')).toContainText('Reading records');
      await expect(page.locator('#project-view')).not.toContainText(/last pass|pass due|pass running|idle/i);
    } finally {
      open = true;
      for (const answer of held) answer();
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

/** The live picture as the server gives it, with one project's loop replaced. */
async function withLoop(page: Page, loop: object): Promise<void> {
  await page.unrouteAll({ behavior: 'wait' });
  await page.route('**/api/live*', async (route) => {
    const picture = await (await route.fetch({ url: route.request().url().split('?')[0]! })).json() as LivePicture;
    Object.assign(picture.projects[0]!.loop, { passStartedAt: undefined, nextPassAt: undefined, stagesNow: [] }, loop);
    await route.fulfill({ json: { ...picture, revision: JSON.stringify(loop) } });
  });
  await page.reload();
}

test('a pass is said to be running or due, with and without the loop’s word on when it began', async ({ page }) => {
  await consoleOn(page, async () => {
    const ago = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();
    const line = page.locator('#map .loop-line');
    // The loop plans and has no run yet: its next start lies in the past.
    await withLoop(page, { state: 'between', nextPassAt: ago(3) });
    await expect(line).toHaveText(/^pass due/);
    await expect(page.locator('#map')).not.toContainText(/next pass|-\d+m/);
    await withLoop(page, { state: 'between', nextPassAt: ago(-5) });
    await expect(line).toHaveText(/^next pass [45]m/);
    await withLoop(page, { state: 'in-pass', passStartedAt: ago(3), stagesNow: ['sweep'] });
    await expect(line).toHaveText(/^pass running 3m/);
    await expect(page.locator('#map .station.passing[data-stage="sweep"]')).toBeAttached();
    await withLoop(page, { state: 'in-pass', stagesNow: [] });
    await expect(line).toHaveText(/^pass running$/);
    await expect(page.locator('#map .station.passing')).toHaveCount(0);
  });
});

/**
 * The live picture with a second project beside the healthy one, a copy of it
 * with something that cannot be read.
 */
async function beside(page: Page, change: (second: LivePicture['projects'][number], picture: LivePicture) => void): Promise<void> {
  await page.unrouteAll({ behavior: 'wait' });
  await page.route('**/api/live*', async (route) => {
    const picture = await (await route.fetch({ url: route.request().url().split('?')[0]! })).json() as LivePicture;
    const second = Object.assign(structuredClone(picture.projects[0]!), { id: 'meridian', name: 'meridian' });
    // Run ids are the coordinator's own, so no two projects share one.
    for (const run of [...second.stations.flatMap((st) => st.runs), ...second.otherRuns]) run.id = `${run.id}_m`;
    change(second, picture);
    picture.projects.push(second);
    await route.fulfill({ json: { ...picture, revision: String(Math.random()) } });
  });
  await page.reload();
  await expect(page.locator('#map [data-key="head-meridian"]')).toBeVisible();
}

test('what cannot be read of one project is said of it, and the healthy one beside it looks as before', async ({ page }) => {
  test.setTimeout(90_000);
  await consoleOn(page, async () => {
    const id = (await live(page)).projects[0]!.id;
    const head = (of: string) => page.locator(`#map [data-key="head-${of}"]`);
    const going = (of: string) => page.locator(`#map .cap[data-project="${of}"][data-run="run_going${of === 'meridian' ? '_m' : ''}"]`);
    const untouched = async (): Promise<void> => {
      await expect(head(id)).not.toContainText(/can’t be read|not known/);
      await expect(head(id).locator('.damaged-mark')).toHaveCount(0);
      await expect(going(id).locator('.cap-time')).toHaveText(/\d+m/);
    };

    await beside(page, (second) => Object.assign(second, { records: 'failed', recordsError: 'runs: permission denied' }));
    await expect(head('meridian').locator('.loop-line')).toHaveText('run records can’t be read');
    await expect(going('meridian')).toHaveClass(/\bold\b/);
    await expect(going('meridian').locator('.cap-time')).toHaveCount(0);
    await expect(going('meridian')).not.toHaveAttribute('aria-label', /\d+m|running/);
    await untouched();

    await beside(page, (second) => { second.damaged = ['runs/run_broken.json', 'scorecards/card_broken.json']; });
    const mark = head('meridian').locator('.damaged-mark');
    await expect(mark).toHaveText('2');
    await mark.click();
    await expect(page.getByRole('dialog', { name: 'Damaged files on meridian' })).toContainText('scorecards/card_broken.json');
    await page.keyboard.press('Escape');
    await untouched();

    await beside(page, (second) => { delete second.waiting; delete second.offTheLine; });
    const count = (await live(page)).projects[0]!.waiting!.count;
    await expect(page.locator('#waiting b')).toHaveText(`${count}+`);
    await expect(page.locator('#waiting')).toHaveAttribute('aria-label', /meridian has no board/);
    await expect(head('meridian')).not.toContainText('all quiet');

    await beside(page, (second) => { second.loop = { state: 'unknown', error: 'loop/armed.json is damaged', stagesNow: [], stall: undefined }; second.stations[2]!.paused = { by: 'x', at: new Date().toISOString() }; });
    await expect(head('meridian').locator('.loop-line')).toHaveText('loop: not known now');
    const station = (of: string) => page.locator(`#map [data-key="station-${of}-sweep"]`);
    await expect(page.locator('#map g.unsure').first()).toBeAttached();
    await expect(station('meridian')).toHaveClass(/\bunsure\b/);
    await expect(station('meridian')).not.toHaveClass(/unarmed/);
    await expect(station('meridian')).not.toHaveClass(/paused/);
    // Over the capsule that covers the station's middle.
    const open = async (of: string): Promise<void> => station(of).click({ position: { x: (await station(of).boundingBox())!.width / 2, y: 4 } });
    await open('meridian');
    await expect(page.locator('.pop')).toContainText('Whether it is paused is not known');
    await expect(page.locator('.pop [data-do="pause"]')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await open(id);
    await expect(page.locator('.pop [data-do="pause"]')).toHaveText('Pause sweep');
    await page.keyboard.press('Escape');
    await untouched();

    await beside(page, (_second, picture) => {
      picture.windowsError = 'usage: cannot read';
      picture.windows = [{ provider: 'claude', subscription: 'a', kind: 'weekly', usedPercent: 40, limitPercent: 70, reservedPercent: 0, roomPercent: 30, readAt: new Date().toISOString(), stale: true, error: 'the newest reading is damaged' }];
    });
    await expect(page.locator('#rail')).toContainText('40%');
    await expect(page.locator('#rail .gauge-failed')).toHaveText('read failed');
    await beside(page, (_second, picture) => { picture.windowsError = 'usage: permission denied'; picture.windows = []; });
    await expect(page.locator('#rail')).toContainText('can’t be read');

    // With one project and no board there is no number to give, not even 0.
    await page.unrouteAll({ behavior: 'wait' });
    await page.route('**/api/live*', async (route) => {
      const picture = await (await route.fetch({ url: route.request().url().split('?')[0]! })).json() as LivePicture;
      delete picture.projects[0]!.waiting;
      await route.fulfill({ json: { ...picture, revision: String(Math.random()) } });
    });
    await page.reload();
    await expect(page.locator('#waiting')).toHaveText('What waits is not known');
  }, { seed: oldRuns });
});
