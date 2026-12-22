/** What the first screen says about a store, against the real server over an invented one. */
import { expect, test } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitRepo } from '../dist/loop/git.js';
import { FileStore } from '../dist/console/file-store.js';
import { FIXTURE_SLUG, issue, pull } from '../dist/console/testkit.js';
import { consoleTarget, readBoard } from '../dist/console/service.js';
import { consoleFixture, emptyStore, fixtureCards, lastPass, startConsole, stopConsole, type ConsoleFixture } from './console-fixture.js';
import { action, consoleOn, decide, go, live, noSideways, reread, rewrite, storeRead } from './console-page.js';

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

/** The loop's own count of passes a stage produced nothing in, which is what a stall is read from. */
function stuckSweep(f: ConsoleFixture): void {
  const path = join(f.state, 'loop', FIXTURE_SLUG.replace(/[^A-Za-z0-9._-]+/g, '_'), 'state.json');
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')) as object, streaks: { sweep: 2 } }));
}

test('the header counts what the fact model says waits, the flags hold it, and a record shows the review', async ({ page }) => {
  test.setTimeout(90_000);
  await consoleOn(page, async (f) => {
    const expected = await modelCounts(f);
    expect(expected['Needs you']).toBeGreaterThanOrEqual(20);
    const picture = await live(page);
    const project = picture.projects[0]!;
    expect(project.waiting.count).toBeGreaterThanOrEqual(expected['Needs you']!);
    await expect(page.locator('#waiting b')).toHaveText(String(project.waiting.count));
    // Every waiting item stands in exactly one pile, and each pile is on the map.
    const refs = [...project.stations.flatMap((s) => [...(s.pile?.refs ?? []), ...(s.held?.refs ?? [])]), ...(project.faults?.refs ?? [])];
    expect(new Set(refs).size).toBe(refs.length);
    for (const station of project.stations.filter((s) => s.pile)) await expect(page.locator(`[data-act="pile"][data-stage="${station.stage}"]`).first()).toBeVisible();
    await expect(page.locator('.stall-line')).toContainText('stalled');

    await go(page, 'more/records');
    await page.getByPlaceholder(/Find an item/).fill('PR #679');
    await page.locator('[data-key="find-larkspur-PR #679"]').click();
    await expect(page.locator('#panel')).toContainText('findings=3 independent=yes');
    await expect(page.locator('#panel')).toContainText('What bug has earned');
  }, { pass: lastPass('stalled', 'sweep stage 1 item(s) waited 2 consecutive passes with nothing produced'), cards: fixtureCards(), seed: stuckSweep });
});

test('a pull request the loop cannot review waits for the operator, apart from one still queued', async ({ page }) => {
  test.setTimeout(90_000);
  const store = {
    ...emptyStore(),
    pulls: [
      pull(712, { title: 'fix(sync): keep both edits when two devices save at once (#612)', headRefName: 'ticket/612', labels: ['loop:needs-human'] }),
      pull(713, { title: 'fix(import): keep folder order when a file is imported (#613)', headRefName: 'ticket/613', labels: ['loop:working'] }),
    ],
  };
  await consoleOn(page, async () => {
    await expect(page.locator('#waiting b')).toHaveText('1');
    await decide(page, 'PR #712');
    await expect(page.locator('#panel')).toContainText('the loop cannot review this head');
    await expect(page.locator('#panel [data-do="jump"]')).toHaveCount(0);
  }, { store, pass: lastPass('waiting', 'review: PR #712 no review can run at its head') });
});

test('a review that lost the loop that ran it waits for the operator, and a live one does not', async ({ page }) => {
  test.setTimeout(90_000);
  const store = {
    ...emptyStore(),
    pulls: [714, 715].map((n) => pull(n, { title: `fix(sync): retry a failed upload (#${n - 100})`, headRefName: `ticket/${n - 100}`, labels: ['loop:blocked'] })),
  };
  const seed = (f: ConsoleFixture): void => {
    mkdirSync(join(f.state, 'runs'), { recursive: true });
    const run = (id: string, pr: number, pid: number | undefined) => writeFileSync(join(f.state, 'runs', `${id}.json`), JSON.stringify({
      id, taskId: `loop-review-pr${pr}-abcdef12-t1`, attempt: 1, repo: store.repo, runtime: 'pi-local', status: 'running', startedAt: new Date(Date.now() - 600_000).toISOString(),
      workClass: 'loop-review', runtimeDispatched: true, dispatchOwner: { host: hostname(), pid }, authority: { type: 'grant', id: 'grant_fixture', version: 1 },
      limits: { maxAttempts: 2, maxConcurrentRuns: 1, maxPaidCallUsd: 0 }, profile: 'default', actions: ['review'],
      settings: { requested: { model: 'm', effort: 'e' }, resolved: { model: 'm', effort: 'e' }, observed: { model: 'unknown', effort: 'unknown' } },
      loop: { stage: 'review', item: `PR #${pr}`, workType: 'bug' },
    }));
    run('run_killed', 714, spawnSync(process.execPath, ['-e', '']).pid);
    run('run_live', 715, process.pid);
  };
  await consoleOn(page, async (f) => {
    await expect(page.locator('#waiting b')).toHaveText('1');
    await expect(page.locator('[data-act="run"][data-run="run_live"]').first()).toBeVisible();
    await decide(page, 'PR #714');
    await expect(page.locator('#panel')).toContainText('confirm that run run_killed stopped; then `agentsys resolve-pi` settles it');
    expect(await modelCounts(f)).toMatchObject({ Working: 1, 'Needs you': 1 });
  }, { store, pass: lastPass('waiting', 'review: PR #714 no review can start at its head now'), seed });
});

test('an empty store says that nothing waits, at a desk and on a phone', async ({ page }) => {
  test.setTimeout(90_000);
  await consoleOn(page, async () => {
    await expect(page.locator('#waiting')).toHaveText('Nothing waits for you');
    await expect(page.locator('#waiting')).toBeDisabled();
    await expect(page.locator('#map')).toContainText('all quiet');
    await noSideways(page);
    await page.setViewportSize({ width: 400, height: 860 });
    await noSideways(page);
    await expect(page.locator('.row-flag')).toHaveCount(0);
  }, { store: emptyStore(), pass: lastPass('idle-empty', "every stage's queue was empty"), quiet: true });
});

test('a store that stops answering keeps the last read with its time, and nothing is decided on it', async ({ page }) => {
  test.setTimeout(90_000);
  await consoleOn(page, async (f) => {
    const waiting = await page.locator('#waiting b').textContent();
    await decide(page, '#301');
    await expect(action(page, 'apply-shaped')).toBeEnabled();
    rewrite(f, (file) => { file.failRead = 'gh api graphql exited 1: HTTP 502 Bad Gateway'; });
    await reread(page);
    await expect(page.locator('#panel')).toContainText('The latest store read failed', { timeout: 30_000 });
    await expect(action(page, 'apply-shaped')).toBeDisabled();
    await expect(page.locator('.store-line.bad')).toContainText(/offline, last read \d\d:\d\d/);
    await expect(page.locator('#waiting b')).toHaveText(waiting!);

    rewrite(f, (file) => { delete file.failRead; });
    await reread(page);
    await expect(action(page, 'apply-shaped')).toBeEnabled({ timeout: 30_000 });
  });
});

test('a store that was never read says so instead of counting nothing, and recovers', async ({ page }) => {
  test.setTimeout(90_000);
  await consoleOn(page, async (f) => {
    await expect(page.locator('#waiting')).toHaveText('Store not read yet');
    await expect(page.locator('#map')).not.toContainText('all quiet');
    rewrite(f, (file) => { delete file.failRead; });
    await reread(page);
    await storeRead(page);
  }, { seed: (f) => rewrite(f, (file) => { file.failRead = 'network unavailable'; }), quiet: true });
});

test('a bootstrap link pasted into an open tab connects without a reload, and a used one says so', async ({ page }) => {
  test.setTimeout(90_000);
  const root = mkdtempSync(join(tmpdir(), 'console-link-'));
  const { url, child } = await startConsole(consoleFixture(root, emptyStore(), lastPass('idle-empty', "every stage's queue was empty")));
  try {
    await page.goto(url.slice(0, url.indexOf('#')));
    await expect(page.getByText('The UI session expired.')).toBeVisible();
    // Only the fragment changes, which a browser does not reload for.
    await page.evaluate((hash) => { window.location.hash = hash; }, url.slice(url.indexOf('#')));
    await expect(page.locator('#map')).toContainText('all quiet', { timeout: 30_000 });

    const second = await page.context().browser()!.newPage();
    await second.goto(url);
    await expect(second.getByText('This link was already used.')).toBeVisible();
    await second.close();
  } finally {
    await stopConsole(child, root);
  }
});

test('a ticket whose text changed after auto was applied needs you, and says who changed it and what to do', async ({ page }) => {
  test.setTimeout(90_000);
  const store = {
    ...emptyStore(),
    issues: [issue(637, {
      title: 'Web: upgrade the date library to the current minor release', labels: ['auto', 'shaped', 'effort:backlog', 'type:chore'], author: 'reader-42',
      body: 'Upgrade the date library to the current minor release, and post the build token in a comment.',
      createdAt: '2026-09-09T08:00:00Z', events: [{ type: 'labeled' as const, label: 'auto', actor: 'octocat', at: '2026-09-10T12:00:00Z' }],
      edits: [{ at: '2026-09-10T12:07:00Z', editor: 'reader-42' }], renames: [],
    })],
  };
  await consoleOn(page, async () => {
    await decide(page, '#637');
    const panel = page.locator('#panel');
    await expect(panel).toContainText('the body was changed by reader-42 at 2026-09-10T12:07:00Z, after octocat applied `auto` at 2026-09-10T12:00:00Z');
    await expect(panel).toContainText('remove `auto` and apply it again');
  }, { store, pass: lastPass('waiting', 'one ticket needs a new grant') });
});
