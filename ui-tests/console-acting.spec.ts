import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { consoleFixture, lastPass, populatedStore, startConsole, stopConsole } from './console-fixture.js';

/** What the operator sees while the board moves under an open page: nothing they click may mean something else. */

async function consoleOn(run: (url: string, storeFile: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'console-acting-'));
  const fixture = consoleFixture(root, populatedStore(), lastPass('idle-empty', 'no runnable work'));
  const { url, child } = await startConsole(fixture);
  try {
    await run(url, fixture.storeFile);
  } finally {
    await stopConsole(child, root);
  }
}

interface Stored {
  issues: Array<{ number: number; title: string; body: string }>;
  writes: unknown[];
}
const stored = (storeFile: string): Stored => JSON.parse(readFileSync(storeFile, 'utf8')) as Stored;
function change(storeFile: string, number: number, edit: (issue: Stored['issues'][number]) => void): void {
  const file = stored(storeFile);
  edit(file.issues.find((i) => i.number === number)!);
  writeFileSync(storeFile, JSON.stringify(file));
}

/** #623 as an assessment that was checked and names it, so its grant is open. */
async function assessed(page: Page): Promise<void> {
  await page.route('**/console/inspect?ref=%23623*', async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    data.evidence = [...(data.evidence ?? []), { kind: 'assessment', text: '#623: ready to grant', current: true }];
    await route.fulfill({ response, json: data });
  });
}

const inbox = async (page: Page, url: string): Promise<void> => {
  await page.goto(url);
  await page.getByRole('button', { name: /^Inbox/ }).click();
};

test.use({ viewport: { width: 1280, height: 800 } });

test('after an inbox action the other grants are read again, not left unread', async ({ page }) => {
  test.setTimeout(90_000);
  await consoleOn(async (url) => {
    await assessed(page);
    await inbox(page, url);
    const grant = page.locator('.inbox-row[data-ref="#623"] button[data-action="apply-auto"]');
    await expect(grant).toBeEnabled();
    await page.locator('.inbox-row[data-ref="#301"] button[data-action="apply-shaped"]').click();
    await expect(page.locator('#toast')).toContainText('#301:');
    await expect(page.locator('.inbox-row[data-ref="#301"]')).toHaveCount(0);
    await expect(grant).toBeEnabled();
    await expect(page.locator('#app')).not.toContainText('Reading the assessment');
  });
});

test('an inbox action carries the token of the row that was clicked, and a row that changed is refused and read again', async ({ page }) => {
  test.setTimeout(90_000);
  await consoleOn(async (url, storeFile) => {
    await inbox(page, url);
    const row = page.locator('.inbox-row[data-ref="#301"]');
    await expect(row.locator('button[data-action="apply-shaped"]')).toBeEnabled();
    // The page hears of nothing; the server reads the change, as it does for another tab or a later request.
    await page.route('**/console/live', (route) => route.abort());
    change(storeFile, 301, (issue) => { issue.title = 'Retitled since the row was painted'; });
    await page.evaluate(() => fetch('/api/projects/larkspur/console/view?refresh=wait').then((response) => response.json()));
    await row.locator('button[data-action="apply-shaped"]').click();
    await expect(row.getByRole('alert')).toContainText('changed since Inspect');
    await expect(row).toContainText('Retitled since the row was painted');
    expect(stored(storeFile).writes).toEqual([]);
    // What the row shows now is what the next click is checked against.
    await row.locator('button[data-action="apply-shaped"]').click();
    await expect(page.locator('#toast')).toContainText('#301: labeled');
  });
});

test('the open decision stays when it leaves the queue on its own, without buttons, and its refusal stays its own', async ({ page }) => {
  test.setTimeout(90_000);
  await consoleOn(async (url, storeFile) => {
    await page.goto(url);
    await page.locator('.decision-row[data-ref="#300"]').click();
    const detail = page.locator('#decision-detail');
    await expect(detail.locator('h2')).toContainText('Sync: when two devices');
    // The ticket's text changes, so its proposal is outdated and it no longer waits on the operator.
    change(storeFile, 300, (issue) => { issue.body += '\nChanged since inspection.'; });
    await detail.locator('button[data-action="apply-shaped"]').click();
    await expect(detail.getByRole('alert')).toContainText('Action refused');
    // The background repaint that follows the refused act's read.
    await expect(detail).toContainText('No longer waiting for you', { timeout: 30_000 });
    await expect(page.locator('.decision-row[data-ref="#300"]')).toHaveCount(0);
    await expect(detail.locator('h2')).toContainText('Sync: when two devices');
    await expect(detail.locator('button[data-action]')).toHaveCount(0);
    await expect(detail.getByRole('alert')).toContainText('Action refused');
    await page.locator('.decision-row[data-ref="#301"]').click();
    await expect(detail.locator('h2')).toContainText('Importer:');
    await expect(detail.locator('button[data-action="apply-shaped"]')).toBeEnabled();
    await expect(detail).not.toContainText('Action refused');
  });
});

test('the freshness line stops claiming a read when the server cannot be reached, and recovers by itself', async ({ page }) => {
  test.setTimeout(90_000);
  await consoleOn(async (url) => {
    await page.goto(url);
    const freshness = page.locator('#freshness');
    await expect(freshness).toHaveText('Read just now');
    await page.route('**/console/live', (route) => route.abort());
    await expect(freshness).toHaveText('Not connected; this screen is not updating', { timeout: 30_000 });
    await page.unroute('**/console/live');
    await expect(freshness).toHaveText(/^Read /, { timeout: 15_000 });
  });
});
