/** The saved copy is shown while the store is still being read, and the read takes nothing the operator typed. */
import { expect, test } from '@playwright/test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCoordinatorCommands } from '../dist/commands.js';
import { createConsoleCommands } from '../dist/console/commands.js';
import { FileStore } from '../dist/console/file-store.js';
import { consoleTarget } from '../dist/console/service.js';
import { ACCOUNT, FIXTURE_SLUG } from '../dist/console/testkit.js';
import { GitRepo } from '../dist/loop/git.js';
import { loopDir } from '../dist/loop/pass.js';
import { startUiServer } from '../dist/ui/server.js';
import type { StoreSnapshot } from '../src/console/snapshot.js';
import { consoleFixture, feedOver, fixtureCards, lastPass, populatedStore } from './console-fixture.js';
import { action, go, reread } from './console-page.js';

/** A store read that stays pending until the test answers it, so the page can be looked at meanwhile. */
class Pending {
  private waiting: Array<(snapshot: StoreSnapshot) => void> = [];
  read(): Promise<StoreSnapshot> {
    return new Promise((resolve) => { this.waiting.push(resolve); });
  }
  async answer(snapshot: StoreSnapshot): Promise<void> {
    await expect.poll(() => this.waiting.length).toBeGreaterThan(0);
    this.flush(snapshot);
  }
  flush(snapshot: StoreSnapshot): void {
    for (const resolve of this.waiting.splice(0)) resolve(snapshot);
  }
}

const retitled = (store: StoreSnapshot, ref: number, title: string): StoreSnapshot =>
  ({ ...store, takenAt: new Date().toISOString(), issues: store.issues.map((i) => (i.number === ref ? { ...i, title } : i)) });

test.use({ viewport: { width: 1440, height: 900 } });

test('the saved copy is painted and marked as one, decisions wait for the read, and typed text stays', async ({ page }) => {
  test.setTimeout(90_000);
  const root = mkdtempSync(join(tmpdir(), 'console-saved-'));
  const before = process.env['AGENTSYS_STATE'];
  const store = populatedStore();
  const f = consoleFixture(root, store, lastPass('progress', 'shape 2/2 produced'), fixtureCards());
  process.env['AGENTSYS_STATE'] = f.state;
  // As a read of the loop's own account saves it; without one no marker is believed.
  const saved: StoreSnapshot = { ...store, account: ACCOUNT, takenAt: new Date(Date.now() - 3 * 3_600_000).toISOString() };
  mkdirSync(loopDir(FIXTURE_SLUG), { recursive: true });
  writeFileSync(join(loopDir(FIXTURE_SLUG), 'console-snapshot.json'), JSON.stringify(saved));

  const source = new Pending();
  const repo = new GitRepo(f.repo);
  const coordinator = createCoordinatorCommands();
  const consoleCommands = createConsoleCommands({
    target: await consoleTarget(repo, source), store: new FileStore(f.storeFile), git: repo, coordinator,
    mergeStage: () => Promise.reject(new Error('unused')),
  });
  const server = await startUiServer({ repoRoots: [f.repo], commands: coordinator, feed: feedOver(f.repo, consoleCommands) });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  try {
    await page.goto(server.url);
    await expect(page.locator('.store-line')).toContainText('saved copy', { timeout: 30_000 });
    await go(page, 'inbox');
    await expect(page.locator('#panel')).toContainText('This is a saved copy from before the console started');
    await expect(page.locator('#panel button[data-action]').first()).toBeDisabled();

    // #652 asks a question: its answer is being typed when the read ends.
    await go(page, 'more/records');
    await page.getByPlaceholder(/Find an item/).fill('652');
    await page.locator('[data-key="find-larkspur-#652"]').click();
    await page.locator('#panel [data-do="decide"]').click();
    const answer = page.locator('#panel textarea[data-draft]');
    await answer.fill('Reproduce it on the tablet build');
    await answer.press('Home');
    for (let i = 0; i < 9; i++) await answer.press('ArrowRight');
    await expect(action(page, 'answer-escalation')).toBeDisabled();

    await source.answer(retitled(saved, 300, 'Sync: merged while the page was open'));
    await expect(action(page, 'answer-escalation')).toBeEnabled({ timeout: 30_000 });
    await expect(answer).toHaveValue('Reproduce it on the tablet build');
    await expect(answer).toBeFocused();
    expect(await answer.evaluate((node: HTMLTextAreaElement) => node.selectionStart)).toBe(9);

    // The freeze form is being written in when another read ends.
    await page.locator('#panel [data-do="record"]').click();
    await page.locator('#panel summary', { hasText: 'Freeze as case' }).click();
    const words = page.getByRole('textbox', { name: 'The expectation, in your words' });
    await words.fill('It should have asked first');
    let read = false;
    const second = reread(page).then(() => { read = true; });
    // The read asked for may start after one already under way, so each is answered until it has its own.
    await expect.poll(() => { source.flush(retitled(saved, 301, 'Importer: retitled once more')); return read; }).toBe(true);
    await second;
    for (let i = 0; i < 2; i++) await page.waitForResponse((response) => response.url().includes('/api/live'));
    await expect(words).toHaveValue('It should have asked first');
    await expect(words).toBeFocused();
    expect(errors).toEqual([]);
  } finally {
    await server.close();
    if (before === undefined) delete process.env['AGENTSYS_STATE'];
    else process.env['AGENTSYS_STATE'] = before;
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
