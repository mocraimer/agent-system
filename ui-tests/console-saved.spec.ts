import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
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

/** A store read that stays pending until the test answers it, so the page can be looked at meanwhile. */
class Pending {
  private waiting: Array<(snapshot: StoreSnapshot) => void> = [];
  read(): Promise<StoreSnapshot> {
    return new Promise((resolve) => { this.waiting.push(resolve); });
  }
  async answer(snapshot: StoreSnapshot): Promise<void> {
    await expect.poll(() => this.waiting.length).toBeGreaterThan(0);
    this.waiting.shift()!(snapshot);
  }
}

const retitled = (store: StoreSnapshot, ref: number, title: string): StoreSnapshot =>
  ({ ...store, takenAt: new Date().toISOString(), issues: store.issues.map((i) => (i.number === ref ? { ...i, title } : i)) });

test.use({ viewport: { width: 1280, height: 800 } });

test('the saved board is painted while the store is still being read, then updates without taking what was typed', async ({ page }) => {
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
  try {
    await page.goto(server.url);
    const freshness = page.locator('#freshness');
    await expect(page.locator('.decision-row[data-ref="#652"]')).toBeVisible();
    await expect(freshness).toHaveText('Saved snapshot, read 3 h ago · refreshing');
    await expect(page.locator('.workspace-summary')).toContainText('Saved snapshot from');

    await page.locator('.decision-row[data-ref="#652"]').click();
    const detail = page.locator('#decision-detail');
    await expect(detail.locator('.decision-meta')).toContainText('Saved snapshot · 3 h old');
    const decide = detail.locator('button[data-action]').first();
    await expect(decide).toBeDisabled();
    await expect(detail.locator('.decision-action')).toContainText('Actions are unavailable while this is a saved snapshot');
    await page.getByRole('button', { name: /^Inbox/ }).click();
    await expect(page.locator('.inbox-row[data-ref="#652"] button[data-action="answer-escalation"]')).toBeDisabled();
    await expect(page.locator('#app')).toContainText('Actions are unavailable while this is a saved snapshot');
    await page.getByRole('button', { name: /^Board/ }).click();
    await page.locator('.decision-row[data-ref="#652"]').click();
    const answer = detail.getByRole('textbox', { name: 'Answer posted on the ticket' });
    await answer.fill('Reproduce it on the tablet build');
    await answer.press('Home');
    for (let i = 0; i < 9; i++) await answer.press('ArrowRight');
    const search = page.getByRole('searchbox', { name: 'Find a decision' });
    await search.fill('e');
    await answer.focus();

    await source.answer(retitled(saved, 300, 'Sync: merged while the page was open'));
    await expect(page.locator('.decision-row[data-ref="#300"]')).toContainText('merged while the page was open');
    await expect(freshness).toHaveText('Read just now');
    await expect(decide).toBeEnabled();
    await expect(answer).toHaveValue('Reproduce it on the tablet build');
    await expect(answer).toBeFocused();
    expect(await answer.evaluate((node: HTMLTextAreaElement) => node.selectionStart)).toBe(9);
    await expect(search).toHaveValue('e');
    await expect(page.locator('.decision-row[data-ref="#652"]')).toHaveAttribute('aria-current', 'true');

    // The freeze form is being written in when another read ends.
    await page.getByRole('button', { name: /^Inbox/ }).click();
    await page.locator('.inbox-row[data-ref="#300"] .item-ref').click();
    const words = page.getByRole('textbox', { name: 'The expectation, in your words' });
    await words.fill('It should have asked first');
    await source.answer(retitled(saved, 300, 'Sync: retitled once more'));
    await expect(page.getByRole('heading', { name: /retitled once more/ })).toBeVisible();
    await expect(words).toHaveValue('It should have asked first');
    await expect(words).toBeFocused();
  } finally {
    await server.close();
    if (before === undefined) delete process.env['AGENTSYS_STATE'];
    else process.env['AGENTSYS_STATE'] = before;
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
