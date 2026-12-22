/** The decision panel: its widths, its evidence, late answers, and what it refuses to offer. */
import { expect, test, type Page, type Route } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { signedAcceptedMarker } from '../dist/loop/testkit.js';
import { issue, proposal } from '../dist/console/testkit.js';
import { comment, populatedStore, type ConsoleFixture } from './console-fixture.js';
import { action, consoleOn, decide, go, noSideways } from './console-page.js';

const shots = join(process.cwd(), 'test-results', 'decision-workspace');
mkdirSync(shots, { recursive: true });

// A long shaping proposal, so the evidence is exercised at a realistic length.
const CAPTURED_PROPOSAL = `## Why

A reader who edits the same collection on two devices while one is offline loses the offline
device's changes. Checked in this checkout against the current dev head.

**What happens now.** The web app and the extension both send a full copy of a collection when they
reconnect (sync/push.ts:42). The API stores whichever copy arrives last
(api/collections/save.ts:88) and answers 200 to both. Nothing compares the two copies, so an
article added on the laptop at 09:00 disappears when the phone, offline since 08:30, reconnects at
09:15 with its older list.

**Why it matters.** Collections are the feature readers use to plan what to read, and the support
inbox has three reports of "my saved articles vanished" in the last month, each from a reader who
uses the app on two devices. None of them was reproducible on one device.

**What the fix touches.** sync/push.ts sends the changes since the last acknowledged version
instead of the whole list; api/collections/save.ts applies them to the stored list, keeps both
sides' additions, and treats a removal on one side and an edit on the other as an edit. The
conflict rule lives in one function with its own tests.

Out of scope: tags and highlights sync through a different path and keep their current behaviour;
a later ticket can move them onto the same rule.`;

/** Hold one real server response until the test lets it through. */
async function deferResponse(page: Page, pattern: string) {
  let arrived!: () => void;
  let release!: () => void;
  const requested = new Promise<void>((resolve) => { arrived = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route(pattern, async (route: Route) => {
    const response = await route.fetch();
    arrived();
    await gate;
    await route.fulfill({ response });
  }, { times: 1 });
  return {
    requested,
    release: async () => {
      const received = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith('/console/inspect'));
      release();
      await received;
      await page.evaluate(() => new Promise<void>((resolve) => { requestAnimationFrame(() => requestAnimationFrame(() => resolve())); }));
    },
  };
}

for (const width of [1440, 768, 390, 320]) {
  test(`the oldest decision, its evidence and its action at ${width}px`, async ({ page }) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width, height: 900 });
    await consoleOn(page, async () => {
      await noSideways(page);
      await go(page, 'inbox');
      const title = page.locator('#panel h1');
      await expect(title).toBeFocused();
      await expect(page.locator('#panel .panel-actions')).toBeInViewport();
      await noSideways(page);
      await page.keyboard.press('Escape');
      // The shape pile holds many, so there is a next one to turn to.
      await decide(page, '#301');
      const first = await title.textContent();
      await page.locator('#panel [aria-label="Next in the pile"]').click();
      await expect(title).not.toHaveText(first!);
      await page.screenshot({ path: join(shots, `${width}-decision.png`) });
      await page.locator('#panel [data-act="close"]').click();
      await expect(page.locator('#panel')).toBeHidden();
      await noSideways(page);
    });
  });
}

test('a late answer about one item cannot replace a later one, or another view', async ({ page }) => {
  test.setTimeout(90_000);
  await consoleOn(page, async () => {
    await decide(page, '#301');
    const late = await deferResponse(page, '**/console/inspect?ref=%23300*');
    await page.locator('#panel [data-do="jump"][data-ref="#300"]').click();
    await late.requested;
    await page.locator('#panel [data-do="jump"][data-ref="#302"]').click();
    const title = page.locator('#panel h1');
    await expect(title).toContainText('Reader view');
    await late.release();
    await expect(title).toContainText('Reader view');
    await expect(page.locator('#panel header')).toContainText('#302');

    const gone = await deferResponse(page, '**/console/inspect?ref=%23303*');
    await page.locator('#panel [data-do="jump"][data-ref="#303"]').click();
    await gone.requested;
    await go(page, 'time');
    await gone.release();
    await expect(page.locator('#panel')).toBeHidden();
    await expect(page.locator('#time-view')).toBeVisible();
  });
});

test('a record shows a recorded attempt’s build and calls a legacy attempt’s unknown', async ({ page }) => {
  test.setTimeout(90_000);
  const base = { taskId: 'loop-shape-300', attempt: 1, authority: { type: 'grant', id: 'grant_fixture', version: 1 },
    limits: { maxAttempts: 3, maxConcurrentRuns: 1, maxPaidCallUsd: 1 }, runtime: 'claude-local', profile: 'default', actions: ['review'],
    settings: { requested: { model: 'm', effort: 'high' }, resolved: { model: 'm', effort: 'high' }, observed: { model: 'unknown', effort: 'unknown' } },
    repo: 'example-org/larkspur', workClass: 'loop-shape', status: 'completed', loop: { stage: 'shape', item: '#300', workType: 'bug' } };
  const seed = (f: ConsoleFixture): void => {
    mkdirSync(join(f.state, 'runs'), { recursive: true });
    writeFileSync(join(f.state, 'runs', 'run_known.json'), JSON.stringify({ ...base, id: 'run_known', startedAt: '2026-09-17T10:00:00Z',
      build: { digest: 'a'.repeat(64), revision: null, dirty: true, builtAt: '2026-09-17T00:00:00Z' } }));
    writeFileSync(join(f.state, 'runs', 'run_legacy.json'), JSON.stringify({ ...base, id: 'run_legacy', startedAt: '2026-09-16T10:00:00Z' }));
    writeFileSync(join(f.state, 'runs', 'run_attested.json'), JSON.stringify({ ...base, id: 'run_attested', taskId: 'loop-sweep-300',
      loop: { stage: 'sweep', item: '#300', workType: 'bug' }, startedAt: '2026-09-17T11:00:00Z',
      delivery: { status: 'delivered', source: 'operator-attested', by: 'fixture-operator',
        reason: 'I checked this run and its PR.', evidence: ['PR #400'], verifiedAt: '2026-09-17T12:00:00Z' } }));
  };
  await consoleOn(page, async () => {
    await decide(page, '#300');
    await page.locator('#panel [data-do="record"]').click();
    const attempt = (id: string) => page.locator('#panel .cards-list li').filter({ hasText: id }).filter({ hasText: 'delivery' });
    await expect(attempt('run_known')).toContainText(`build ${'a'.repeat(64)}`);
    await expect(attempt('run_legacy')).toContainText('build unknown');
    await expect(attempt('run_attested')).toContainText('attested by the operator, not automatic proof');
    await expect(attempt('run_attested')).toContainText('Attested by fixture-operator.');
  }, { seed });
});

test('a full-length proposal keeps its evidence and action together without page overflow', async ({ page }) => {
  test.setTimeout(120_000);
  const store = populatedStore();
  const body = 'Sync: offline edits to a collection are lost when another device saved first.';
  const shaped = proposal(body);
  shaped.body += `\n\n${CAPTURED_PROPOSAL}`;
  store.issues.push(issue(700, { title: body, body, comments: [shaped] }));
  await consoleOn(page, async () => {
    await decide(page, '#700');
    for (const width of [1440, 390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(page.locator('#panel .document')).toContainText('Out of scope');
      await expect(page.locator('#panel .panel-actions')).toBeInViewport();
      await noSideways(page);
      await page.screenshot({ path: join(shots, `${width}-long-evidence.png`) });
    }
  }, { store });
});

test('an assessment that is not confirmed current, or is missing, cannot grant auto; closing still can', async ({ page }) => {
  test.setTimeout(90_000);
  await consoleOn(page, async () => {
    await decide(page, '#623');
    await expect(page.locator('#panel .panel-actions')).toContainText('Assessment evidence is unavailable');
    await expect(action(page, 'apply-auto')).toBeDisabled();
    await expect(action(page, 'close-not-planned')).toBeEnabled();

    await page.route('**/console/inspect?ref=%23623*', async (route) => {
      const response = await route.fetch();
      const data = await response.json();
      data.evidence = [...(data.evidence ?? []), { kind: 'assessment', text: 'Readable but its currentness could not be checked.', current: null }];
      await route.fulfill({ response, json: data });
    });
    await page.locator('#panel [data-act="close"]').click();
    await decide(page, '#623');
    await expect(page.locator('#panel .document')).toContainText('not confirmed current');
    await expect(action(page, 'apply-auto')).toBeDisabled();
    await expect(action(page, 'close-not-planned')).toBeEnabled();
  });
});

test('accepted findings show the review and hand over to a person, never a merge button', async ({ page }) => {
  test.setTimeout(90_000);
  const store = populatedStore();
  const pr = store.pulls.find((item) => item.number === 679)!;
  pr.comments.push(comment(signedAcceptedMarker(pr.headRefOid)));
  await consoleOn(page, async () => {
    await decide(page, 'PR #679');
    const panel = page.locator('#panel');
    await expect(panel).toContainText('findings accepted');
    await expect(panel).toContainText('findings=3');
    await expect(panel.getByRole('link', { name: /Merge on GitHub/ })).toBeVisible();
    await expect(action(page, 'merge')).toHaveCount(0);
    await page.screenshot({ path: join(shots, 'accepted-findings.png') });
  }, { store });
});

test('keys, reduced motion and text at twice the size keep the decision usable on a phone', async ({ page }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 390, height: 850 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await consoleOn(page, async () => {
    const flag = page.locator('.row-flag').first();
    await flag.focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('#panel h1')).toBeFocused();
    expect(await page.evaluate(() => document.getAnimations().filter((a) => a.playState === 'running' && Number(a.effect?.getTiming().duration) > 100).length)).toBe(0);
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    await noSideways(page);
    await page.screenshot({ path: join(shots, 'text-200-percent.png') });
    await page.keyboard.press('Escape');
    await expect(page.locator('#panel')).toBeHidden();
    await expect(flag).toBeFocused();
  });
});
