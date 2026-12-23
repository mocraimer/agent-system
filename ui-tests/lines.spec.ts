/** The map and the keys that lead from it to a decision, against the real server over an invented store. */
import { expect, test, type Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Ask, LivePicture, StageName } from '../src/console/live.js';
import { issue, pull } from '../dist/console/testkit.js';
import { fixtureStoreConfig } from '../dist/loop/testkit.js';
import { addProject, emptyStore, OPERATOR, oldRuns, parallelRuns } from './console-fixture.js';
import { consoleOn, go, inProcess, live, noSideways, stored } from './console-page.js';

test.use({ viewport: { width: 1440, height: 900 } });

test('the map draws what the server says, at a desk and on a phone, and old addresses lead to it', async ({ page }) => {
  await consoleOn(page, async () => {
    const project = (await live(page)).projects[0]!;
    await expect(page.locator('#waiting b')).toHaveText(String(project.waiting!.count));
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

test('a start is asked about often until the first reads have ended, and then at the usual pace', async ({ page }) => {
  await consoleOn(page, async () => {
    const asked: number[] = [];
    await page.route('**/api/live*', async (route) => {
      asked.push(Date.now());
      const picture = await (await route.fetch({ url: route.request().url().split('?')[0]! })).json() as LivePicture;
      // The first two answers come before the saved board is there, the third while the store is read for the first time.
      if (asked.length <= 2) for (const project of picture.projects) { project.store.state = 'none'; project.records = 'reading'; delete project.waiting; }
      else for (const project of picture.projects) Object.assign(project.store, asked.length === 3 ? { state: 'saved', refreshing: true } : { state: 'fresh', refreshing: false });
      await route.fulfill({ json: { ...picture, revision: `answer ${asked.length}` } });
    });
    await page.reload();
    await expect.poll(() => asked.length, { timeout: 15_000 }).toBeGreaterThanOrEqual(5);
    expect(asked[3]! - asked[0]!, 'the board follows its first read closely').toBeLessThan(2000);
    expect(asked[4]! - asked[3]!, 'nothing is left to wait for').toBeGreaterThan(1500);
  });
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

/** The live picture as the server gives it, changed on its way to the page. */
async function stubbed(page: Page, change: (picture: LivePicture) => void, shows = 'meridian'): Promise<void> {
  await page.unrouteAll({ behavior: 'wait' });
  await page.route('**/api/live*', async (route) => {
    const picture = await (await route.fetch({ url: route.request().url().split('?')[0]! })).json() as LivePicture;
    change(picture);
    await route.fulfill({ json: { ...picture, revision: String(Math.random()) } });
  });
  await page.reload();
  await expect(page.locator(`#map [data-key="head-${shows}"]`)).toBeVisible();
}

test('what cannot be read of one project is said of it, and the healthy one beside it looks as before', async ({ page }) => {
  test.setTimeout(90_000);
  await consoleOn(page, async () => {
    const projects = (await live(page)).projects;
    const id = projects.find((p) => p.name !== 'meridian' && p.name !== 'ghost')!.id;
    const meridian = projects.find((p) => p.name === 'meridian')!.id;
    const head = (of: string) => page.locator(`#map [data-key="head-${of}"]`);
    const untouched = async (): Promise<void> => {
      await expect(head(id)).not.toContainText(/can’t be read|not known|reading/);
      await expect(head(id).locator('.damaged-mark')).toHaveCount(0);
      await expect(page.locator(`#map .cap[data-project="${id}"][data-run="run_going"] .cap-time`)).toHaveText(/\d+m/);
    };

    // Real files: meridian's state and store are cut short, two of its records are not records, and a usage reading and a reservation are damaged.
    await expect(head(meridian).locator('.loop-line')).toHaveText('loop: not known now');
    await expect(head(meridian).locator('.store-line')).toHaveText('can’t be read');
    await expect(head(meridian).locator('.damaged-mark')).toHaveText('2');
    await head(meridian).locator('.damaged-mark').click();
    await expect(page.getByRole('dialog', { name: 'Damaged files on meridian' })).toContainText('card_cut.json');
    await page.keyboard.press('Escape');
    const known = (await live(page)).projects.find((p) => p.id === id)!.waiting!.count;
    await expect(page.locator('#waiting b')).toHaveText(`${known}+`);
    await expect(page.locator('#waiting')).toHaveAttribute('aria-label', /meridian.*no board/);
    await expect(head(meridian)).not.toContainText('all quiet');
    const station = (of: string) => page.locator(`#map [data-key="station-${of}-sweep"]`);
    await expect(station(meridian)).toHaveClass(/\bunsure\b/);
    await expect(station(meridian)).not.toHaveClass(/unarmed|paused/);
    // Over a capsule that may cover the station's middle.
    const open = async (of: string): Promise<void> => station(of).click({ position: { x: (await station(of).boundingBox())!.width / 2, y: 4 } });
    await open(meridian);
    await expect(page.locator('.pop')).toContainText('Whether it is paused is not known');
    await expect(page.locator('.pop [data-do="pause-ask"]')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await open(id);
    await expect(page.locator('.pop [data-do="pause-ask"]')).toHaveText('Pause sweep');
    await page.keyboard.press('Escape');
    // The windows that can be read are drawn, and the notice beside them.
    await expect(page.locator('#rail')).toContainText('40%');
    await expect(page.locator('#rail .gauge-failed')).toHaveText('read failed');
    await expect(page.locator('#rail [data-key="unreadable"]')).toContainText('not all read');
    await expect(page.locator('#rail [data-key="unreadable"]')).toHaveAttribute('aria-label', /may be too large/);
    // A damaged armed record with no project of its own is a project that cannot be read.
    await expect(page.locator('#map .store-line.bad')).toHaveCount(2);
    await untouched();

    await go(page, 'improve');
    await expect(page.locator('#improve-view .imp-error').first()).toContainText('not known whether it is paused or when it last ran');
    await go(page, 'map');

    // What one project's files cannot bring about: every project's records at once, and the moment after a start.
    await stubbed(page, (picture) => {
      const second = picture.projects.find((p) => p.id === meridian)!;
      Object.assign(second, { records: 'failed', recordsError: 'runs: permission denied' });
      const going = picture.projects.find((p) => p.id === id)!.stations.flatMap((st) => st.runs).find((r) => r.id === 'run_going')!;
      second.stations.find((st) => st.stage === 'sweep')!.runs = [{ ...going, id: 'run_old' }];
    });
    await expect(head(meridian).locator('.loop-line')).toHaveText('run records can’t be read');
    const old = page.locator(`#map .cap[data-run="run_old"]`);
    await expect(old).toHaveClass(/\bold\b/);
    await expect(old.locator('.cap-time')).toHaveCount(0);
    await expect(old).not.toHaveAttribute('aria-label', /\d+m|running/);
    await untouched();

    await stubbed(page, (picture) => {
      const second = picture.projects.find((p) => p.id === meridian)!;
      second.loop = { state: 'unknown', stagesNow: [] };
    });
    await expect(head(meridian).locator('.loop-line')).toHaveText('reading the loop…');
    await expect(station(meridian)).not.toHaveClass(/unsure/);
    await untouched();

    // With no board anywhere there is no number to give, not even 0.
    await stubbed(page, (picture) => { for (const p of picture.projects) delete p.waiting; });
    await expect(page.locator('#waiting')).toHaveText('What waits is not known');
  }, {
    seed: (f) => {
      oldRuns(f);
      const second = addProject(f, 'meridian');
      writeFileSync(join(second.loop, 'state.json'), '{"repo":');
      writeFileSync(second.storeFile, '{"items":');
      for (const [dir, name] of [['runs', 'run_cut.json'], ['scorecards', 'card_cut.json']] as const) {
        mkdirSync(join(f.state, dir), { recursive: true });
        writeFileSync(join(f.state, dir, name), JSON.stringify({ repo: second.slug }));
      }
      const ghost = join(f.state, 'loop', 'example-org_ghost');
      mkdirSync(ghost, { recursive: true });
      writeFileSync(join(ghost, 'armed.json'), '{"slug":');
      mkdirSync(join(f.state, 'usage-readings'), { recursive: true });
      const reading = (ago: number, text?: string): void => {
        const at = new Date(Date.now() - ago).toISOString();
        writeFileSync(join(f.state, 'usage-readings', `claude-max-${at.replace(/[:.]/g, '-')}.json`), text ?? JSON.stringify({
          subscriptionId: 'claude-max', observedAt: at, source: 'invented',
          windows: [{ kind: 'weekly', vendorLabel: 'weekly', usedPercent: 40, resetsAt: new Date(Date.now() + 86_400_000).toISOString() }],
        }));
      };
      reading(120_000);
      reading(60_000, '{"windows":');
      mkdirSync(join(f.state, 'reservations'), { recursive: true });
      writeFileSync(join(f.state, 'reservations', 'res_cut.json'), '{"state":');
    },
  });
});

test('runs going on side by side are all drawn, one capsule each, and every one opens', async ({ page }) => {
  test.setTimeout(90_000);
  await consoleOn(page, async () => {
    const runs = { run_reviewa: 'PR #679', run_reviewb: 'PR #686', run_reviewc: 'PR #702', run_sweepa: '#636', run_sweepb: '#623', run_fixa: 'PR #691' };
    const caps = page.locator('#map .cap[data-act="run"]');
    await expect(caps).toHaveCount(Object.keys(runs).length);
    const boxes = await caps.evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().toJSON() as DOMRect));
    boxes.forEach((a, i) => boxes.slice(i + 1).forEach((b) => {
      expect(a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top, `${JSON.stringify(a)} covers ${JSON.stringify(b)}`).toBe(true);
    }));
    for (const [id, ref] of Object.entries(runs)) {
      await page.locator(`#map .cap[data-run="${id}"]`).click();
      await expect(page.locator('#panel header')).toContainText(`${ref} · `);
      await page.keyboard.press('Escape');
    }
    // A pass says every stage it has a run in, not only the last one it took up.
    await withLoop(page, { state: 'in-pass', stagesNow: ['sweep', 'review', 'fix'] });
    await expect(page.locator('#map .station.passing')).toHaveCount(3);
    await go(page, 'project/larkspur');
    await expect(page.locator('#main')).toContainText('A pass is running at sweep, review, and fix.');
  }, { seed: parallelRuns });
});

test('of two flags on a line the longer wait stands higher, whatever their size', async ({ page }) => {
  await consoleOn(page, async () => {
    const day = 86_400_000;
    const waits: Array<[StageName, number, number, Ask]> = [['shape', 130, 20, 'approve'], ['assess', 103, 1, 'let-build'], ['sweep', 97, 2, 'answer'], ['review', 40, 1, 'look'], ['merge', 0.1, 3, 'merge']];
    await stubbed(page, (picture) => {
      const project = picture.projects.find((p) => p.name === 'larkspur')!;
      for (const station of project.stations) {
        delete station.pile;
        delete station.held;
        const found = waits.find(([stage]) => stage === station.stage);
        if (!found) continue;
        const [, wait, count, ask] = found;
        station.pile = { ask, count, refs: Array.from({ length: count }, (_, i) => `#${i + 1}`), oldestAt: new Date(Date.now() - wait * day).toISOString(), title: 'A title long enough to take more than one line of a flag' };
      }
      project.waiting = { count: 27, oldestAt: new Date(Date.now() - 130 * day).toISOString(), oldestRef: '#1' };
    }, 'larkspur');
    const tops: number[] = [];
    for (const [stage] of waits) tops.push((await page.locator(`#map .flag[data-project="larkspur"][data-stage="${stage}"]`).boundingBox())!.y);
    expect(tops).toEqual([...tops].sort((a, b) => a - b));
    expect(new Set(tops).size).toBe(tops.length);
  });
});

test('where the loop works only on its own account’s items, another account’s are listed and nothing is offered for them', async ({ page }) => {
  const labels = ['escalated', 'shaped', 'auto'];
  const store = {
    ...emptyStore(),
    issues: [issue(11, { author: OPERATOR, title: 'Ours', labels }), issue(12, { author: 'passer-by', title: 'A stranger’s ticket', labels })],
    pulls: [pull(120, { author: 'passer-by', title: 'A stranger’s change', sameRepo: false, checks: 'failure' })],
  };
  await consoleOn(page, async (f) => {
    const project = (await live(page)).projects[0]!;
    expect(project.stations.flatMap((s) => [...(s.pile?.refs ?? []), ...(s.held?.refs ?? []), ...s.queued])).toEqual(['#11']);
    await expect(page.locator('#waiting b')).toHaveText('1');
    await expect(page.locator('#map')).not.toContainText('#12');
    await go(page, `project/${project.id}`);
    await page.locator('[data-do="off"]').click();
    await expect(page.locator('.pj-off')).toContainText('and this loop works on nothing else');
    for (const ref of ['#12', 'PR #120']) {
      await page.locator(`.pj-off [data-ref="${ref}"]`).click();
      await expect(page.locator('#panel .standing')).toContainText('not in play');
      await expect(page.locator('#panel [data-do="decide"], #panel [data-key="freeze"]')).toHaveCount(0);
      await page.keyboard.press('Escape');
    }
    // Neither does the server take either of them, asked past the page.
    const refused = await page.evaluate(async (id) => {
      const { csrfToken } = await (await fetch('/api/session')).json() as { csrfToken: string };
      const ask = async (path: string, body: object): Promise<[number, string]> => {
        const answer = await fetch(`/api/projects/${id}/console/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken }, body: JSON.stringify(body) });
        return [answer.status, ((await answer.json()) as { error: { message: string } }).error.message];
      };
      return [await ask('actions', { ref: '#12', action: 'answer-escalation', text: 'Go on.', expected: 'a'.repeat(64) }),
        await ask('cases', { ref: '#12', kind: 'refusal-or-pending', expected: 'refused-or-pending', words: 'It waits.' })];
    }, project.id);
    expect(refused.map(([status]) => status)).toEqual([409, 409]);
    expect(refused[1]![1]).toContain("not opened by the loop's account");
    expect(stored(f).writes).toEqual([]);
  }, { store, config: fixtureStoreConfig({ limitRows: ['| work opened by | loop account |'] }) });
});
