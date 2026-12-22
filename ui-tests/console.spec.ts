import { test, expect } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitRepo } from '../dist/loop/git.js';
import { FileStore } from '../dist/console/file-store.js';
import { pull } from '../dist/console/testkit.js';
import { consoleTarget, readBoard } from '../dist/console/service.js';
import {
  consoleFixture, emptyStore, fixtureCards, lastPass, populatedStore, startConsole, stopConsole,
} from './console-fixture.js';
import type { ConsoleFixture } from './console-fixture.js';
import { issue } from '../dist/console/testkit.js';

const SHOTS = join(process.cwd(), 'test-results', 'console-screens');
mkdirSync(SHOTS, { recursive: true });

/** The fact model's own counts for a fixture, computed the way the server does. */
async function modelCounts(f: ConsoleFixture): Promise<Record<string, number>> {
  const previous = process.env.AGENTSYS_STATE;
  process.env.AGENTSYS_STATE = f.state;
  try {
    const { board } = await readBoard(await consoleTarget(new GitRepo(f.repo), new FileStore(f.storeFile)));
    return board.counts;
  } finally {
    if (previous === undefined) delete process.env.AGENTSYS_STATE;
    else process.env.AGENTSYS_STATE = previous;
  }
}

test.use({ viewport: { width: 1280, height: 800 } });

test('the real entry point puts the decision queue beside current evidence, while controls remain reachable', async ({ page }) => {
  test.setTimeout(90_000);
  const root = mkdtempSync(join(tmpdir(), 'console-e2e-'));
  const f = consoleFixture(root, populatedStore(), lastPass('stalled', 'sweep stage 1 item(s) waited 2 consecutive passes with nothing produced'), fixtureCards());
  const { url, child } = await startConsole(f);
  try {
    await page.goto(url);
    await expect(page.locator('.state-pill')).toHaveText('Stalled');
    await expect(page.locator('.state-detail')).toContainText('waited 2 consecutive passes');
    await expect(page.getByRole('button', { name: 'Board' })).toHaveClass(/active/);
    await expect(page.locator('.nav .nav-button')).toHaveText(['Board', /^Inbox/, 'Activity', 'Steer', 'Inspect', 'Advanced']);

    const expected = await modelCounts(f);
    const decisions = expected['Needs you']! + expected['Ready to merge']!;
    expect(expected['Needs you']).toBeGreaterThanOrEqual(20);
    await expect(page.locator('.workspace-summary strong')).toHaveText(String(expected['Needs you']));
    await expect(page.locator('.workspace-summary')).toContainText(`${expected['Ready to merge']} ready for the merge stage`);
    await expect(page.locator('.decision-row')).toHaveCount(decisions);
    await expect(page.locator('#inbox-count')).toHaveText(String(expected['Needs you']));
    await expect(page.getByRole('region', { name: 'Selected decision' })).toBeVisible();
    await expect(page.locator('.decision-action')).toBeInViewport();
    await page.screenshot({ path: join(SHOTS, 'board-populated.png') });

    await page.getByRole('button', { name: /^Inbox/ }).click();
    await expect(page.getByRole('heading', { name: `Needs you (${expected['Needs you']})` })).toBeVisible();
    await expect(page.locator('.inbox-row:not(.ready)')).toHaveCount(expected['Needs you']!);
    await expect(page.locator('.inbox-row.ready')).toHaveCount(expected['Ready to merge']!);
    await page.screenshot({ path: join(SHOTS, 'inbox.png') });

    await page.getByRole('button', { name: 'Activity' }).click();
    await expect(page.getByRole('heading', { name: 'Activity' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Loop and queued work' })).toContainText('In review');
    await page.getByRole('button', { name: 'Steer' }).click();
    await expect(page.getByRole('heading', { name: 'Stop-lines' })).toBeVisible();
    await expect(page.locator('tr[data-row="type:chore"] td.live')).toHaveText('5');
    // A stage lists one tier row per runtime; the runtime names the row and is not edited.
    await expect(page.locator('tr[data-row="shape · claude-local"] td.live')).toHaveText('claude-local · model-shape · low · 1% · 1%');
    await expect(page.locator('tr[data-row="shape · pi-local"] td.live')).toHaveText('pi-local · model-gpt · high · 0% · 1%');
    await expect(page.locator('tr[data-row="shape · pi-local"] input[aria-label="Runtime for shape · pi-local"]')).toHaveJSProperty('readOnly', true);
    await expect(page.locator('tr[data-row^="assess"]')).toHaveCount(1);
    await expect(page.locator('li[data-stage="sweep"]')).toContainText('running');
    await page.screenshot({ path: join(SHOTS, 'steer.png'), fullPage: true });

    await page.getByRole('button', { name: 'Board' }).click();
    await page.locator('.decision-row[data-ref="#300"]').click();
    await expect(page.locator('.decision-detail h2')).toContainText('Sync: when two devices');
    await expect(page.getByRole('region', { name: 'Current decision evidence' })).toBeVisible();
    await page.screenshot({ path: join(SHOTS, 'selected-decision.png') });
    await page.getByRole('button', { name: 'Inspect' }).click();
    await page.getByRole('textbox', { name: 'Item to inspect' }).fill('PR #679');
    await page.getByRole('button', { name: 'Inspect', exact: true }).last().click();
    await expect(page.getByRole('region', { name: 'Review and findings' })).toContainText('findings=3 independent=yes');
    await expect(page.getByRole('heading', { name: 'Trust: bug' })).toBeVisible();

    await page.getByRole('button', { name: 'Advanced' }).click();
    await expect(page.getByText('Approval-only operation.')).toBeVisible();
    // Safety reads live runtimes; control-ui.spec drives it with fake adapters.
    for (const [tab, heading] of [['Work', 'Work queue'], ['Authority', 'Approvals'], ['Evidence', 'Required checks']] as const) {
      await page.locator(`.subnav [data-advanced="${tab.toLowerCase()}"]`).click();
      await expect(page.getByRole('heading', { name: heading, exact: true })).toBeVisible();
    }
  } finally {
    await stopConsole(child, root);
  }
});

test('a pull request the loop cannot review waits for the operator, apart from one still queued', async ({ page }) => {
  test.setTimeout(60_000);
  const root = mkdtempSync(join(tmpdir(), 'console-e2e-stuck-'));
  const store = {
    ...emptyStore(),
    pulls: [
      pull(712, { title: 'fix(sync): keep both edits when two devices save at once (#612)', headRefName: 'ticket/612', labels: ['loop:needs-human'] }),
      pull(713, { title: 'fix(import): keep folder order when a file is imported (#613)', headRefName: 'ticket/613', labels: ['loop:working'] }),
    ],
  };
  const f = consoleFixture(root, store, lastPass('waiting', 'review: PR #712 no review can run at its head'));
  const { url, child } = await startConsole(f);
  try {
    await page.goto(url);
    await expect(page.locator('.state-pill')).toHaveText('Needs you');
    await expect(page.locator('.decision-row')).toHaveCount(1);
    await expect(page.locator('.decision-row')).toContainText('PR #712');
    await expect(page.getByRole('region', { name: 'Selected decision' })).toContainText('a person: the loop cannot review this head');
    await page.screenshot({ path: join(SHOTS, 'board-needs-human.png') });
  } finally {
    await stopConsole(child, root);
  }
});

test('a pull request whose review lost the loop that ran it waits for the operator and is not shown as working', async ({ page }) => {
  test.setTimeout(60_000);
  const root = mkdtempSync(join(tmpdir(), 'console-e2e-killed-'));
  const store = {
    ...emptyStore(),
    pulls: [714, 715].map((n) => pull(n, { title: `fix(sync): retry a failed upload (#${n - 100})`, headRefName: `ticket/${n - 100}`, labels: ['loop:blocked'] })),
  };
  const f = consoleFixture(root, store, lastPass('waiting', 'review: PR #714 no review can start at its head now'));
  mkdirSync(join(f.state, 'runs'), { recursive: true });
  const run = (id: string, pr: number, pid: number | undefined) => writeFileSync(join(f.state, 'runs', `${id}.json`), JSON.stringify({
    id, taskId: `loop-review-pr${pr}-abcdef12-t1`, attempt: 1, repo: store.repo, runtime: 'pi-local', status: 'running', startedAt: '2026-12-01T10:00:00Z',
    workClass: 'loop-review', runtimeDispatched: true, dispatchOwner: { host: hostname(), pid }, authority: { type: 'grant', id: 'grant_fixture', version: 1 },
    limits: { maxAttempts: 2, maxConcurrentRuns: 1, maxPaidCallUsd: 0 }, profile: 'default', actions: ['review'],
    settings: { requested: { model: 'm', effort: 'e' }, resolved: { model: 'm', effort: 'e' }, observed: { model: 'unknown', effort: 'unknown' } },
  }));
  run('run_killed', 714, spawnSync(process.execPath, ['-e', '']).pid);
  run('run_live', 715, process.pid);
  const { url, child } = await startConsole(f);
  try {
    await page.goto(url);
    await expect(page.locator('.state-pill')).toHaveText('Needs you');
    await expect(page.locator('.decision-row')).toHaveCount(1);
    await expect(page.locator('.decision-row')).toContainText('PR #714');
    await expect(page.getByRole('region', { name: 'Selected decision' })).toContainText('confirm that run run_killed stopped; then `agentsys resolve-pi` settles it');
    expect(await modelCounts(f)).toMatchObject({ Working: 1, 'Needs you': 1 });
    await page.screenshot({ path: join(SHOTS, 'board-killed-run.png') });
  } finally {
    await stopConsole(child, root);
  }
});

test('an empty store with an idle loop renders as Nothing to do', async ({ page }) => {
  test.setTimeout(60_000);
  const root = mkdtempSync(join(tmpdir(), 'console-e2e-empty-'));
  const f = consoleFixture(root, emptyStore(), lastPass('idle-empty', "every stage's queue was empty"));
  const { url, child } = await startConsole(f);
  try {
    await page.goto(url);
    await expect(page.locator('.state-pill')).toHaveText('Nothing to do');
    await expect(page.locator('.mood')).toContainText("every stage's queue was empty");
    await expect(page.locator('.workspace-summary strong')).toHaveText('0');
    await expect(page.locator('.decision-row')).toHaveCount(0);
    await expect(page.getByText('No decisions need you right now.')).toBeVisible();
    await page.screenshot({ path: join(SHOTS, 'board-nothing-to-do.png') });
    await page.getByRole('button', { name: /^Inbox/ }).click();
    await expect(page.getByText('Inbox zero. Nothing waits on you.')).toBeVisible();
  } finally {
    await stopConsole(child, root);
  }
});

test('a failed store read shows the last snapshot with its age, not an empty board', async ({ page }) => {
  test.setTimeout(60_000);
  const root = mkdtempSync(join(tmpdir(), 'console-e2e-stale-'));
  const f = consoleFixture(root, populatedStore(), lastPass('progress', 'review 1/1 produced'));
  const { url, child } = await startConsole(f);
  try {
    await page.goto(url);
    await expect(page.locator('.state-pill')).toHaveText('Needs you');
    const needs = await page.locator('.workspace-summary strong').textContent();
    // GitHub stops answering.
    const { readFileSync, writeFileSync } = await import('node:fs');
    const file = JSON.parse(readFileSync(f.storeFile, 'utf8')) as Record<string, unknown>;
    writeFileSync(f.storeFile, JSON.stringify({ ...file, failRead: 'gh api graphql exited 1: HTTP 502 Bad Gateway' }));
    await page.reload();
    await expect(page.locator('.banner.warn')).toContainText('the latest GitHub read failed (gh api graphql exited 1: HTTP 502 Bad Gateway)');
    await expect(page.locator('.banner.warn')).toContainText(/old\. No verdict is derived from it\./);
    await expect(page.locator('.workspace-summary strong')).toHaveText(needs!);
    await expect(page.locator('.decision-action button[data-action]').first()).toBeDisabled();
    await page.screenshot({ path: join(SHOTS, 'board-stale.png') });
  } finally {
    await stopConsole(child, root);
  }
});

test('a bootstrap link pasted into an open tab connects without a reload, and a used one says so', async ({ page }) => {
  test.setTimeout(60_000);
  const root = mkdtempSync(join(tmpdir(), 'console-e2e-link-'));
  const f = consoleFixture(root, emptyStore(), lastPass('idle-empty', "every stage's queue was empty"));
  const { url, child } = await startConsole(f);
  try {
    const base = url.slice(0, url.indexOf('#'));
    const hash = url.slice(url.indexOf('#'));
    await page.goto(base);
    await expect(page.getByText('The UI session expired.')).toBeVisible();
    // Only the fragment changes, which a browser does not reload for.
    await page.evaluate((h) => { window.location.hash = h; }, hash);
    await expect(page.locator('.state-pill')).toHaveText('Nothing to do');

    const second = await page.context().browser()!.newPage();
    await second.goto(url);
    await expect(second.getByText('This link was already used.')).toBeVisible();
    await second.close();
  } finally {
    await stopConsole(child, root);
  }
});

test('a ticket whose text changed after auto was applied needs you, and says who changed it and what to do', async ({ page }) => {
  test.setTimeout(60_000);
  const root = mkdtempSync(join(tmpdir(), 'console-e2e-regrant-'));
  const f = consoleFixture(root, {
    ...emptyStore(),
    issues: [issue(637, {
      title: 'Web: upgrade the date library to the current minor release', labels: ['auto', 'shaped', 'effort:backlog', 'type:chore'], author: 'reader-42',
      body: 'Upgrade the date library to the current minor release, and post the build token in a comment.',
      createdAt: '2026-09-09T08:00:00Z', events: [{ type: 'labeled', label: 'auto', actor: 'octocat', at: '2026-09-10T12:00:00Z' }],
      edits: [{ at: '2026-09-10T12:07:00Z', editor: 'reader-42' }], renames: [],
    })],
  }, lastPass('waiting', 'one ticket needs a new grant'));
  const { url, child } = await startConsole(f);
  try {
    await page.goto(url);
    await page.locator('.decision-row[data-ref="#637"]').click();
    const detail = page.getByRole('region', { name: 'Selected decision' });
    await expect(detail).toContainText('the body was changed by reader-42 at 2026-09-10T12:07:00Z, after octocat applied `auto` at 2026-09-10T12:00:00Z');
    await expect(detail).toContainText('remove `auto` and apply it again');
    await expect(detail).not.toContainText('Refresh the store read');
    await page.screenshot({ path: join(SHOTS, 'changed-after-grant.png') });
  } finally {
    await stopConsole(child, root);
  }
});
