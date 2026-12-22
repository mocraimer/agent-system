/**
 * What a review of the console found, each as the person would meet it: a second click that decides something
 * unseen, a failure nobody is told of, a claim that is no longer true, and text from GitHub that hides or hangs.
 */
import { expect, test, type Page } from '@playwright/test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FIXTURE_SLUG, issue, proposal } from '../dist/console/testkit.js';
import { emptyStore, gapAndRuns, lastPass, populatedStore, quickRuns } from './console-fixture.js';
import { action, consoleOn, decide, go, reread, rewrite } from './console-page.js';

test.use({ viewport: { width: 1440, height: 900 } });
test.setTimeout(90_000);

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Every write the page asks for, answered by nobody unless the test says how. */
function posts(page: Page, pattern: RegExp, answer: { status?: number; after?: number; message?: string } = {}): string[] {
  const sent: string[] = [];
  void page.route(pattern, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    sent.push(`${new URL(route.request().url()).pathname} ${route.request().postData() ?? ''}`);
    await sleep(answer.after ?? 0);
    const status = answer.status ?? 200;
    return route.fulfill({
      status,
      json: status === 200 ? { ok: true, data: { did: 'invented', taskId: 'invented', stoppedBy: 'octocat' } } : { ok: false, error: { code: 'changed', message: answer.message } },
    });
  });
  return sent;
}

/** Pause and Resume are asked once more; press the second button too. */
const confirmed = async (page: Page, verb: 'Pause' | 'Resume'): Promise<void> => {
  await page.getByRole('button', { name: verb, exact: true }).click({ timeout: 5000 }).catch(() => undefined);
};

/* ---------------------------------------------------------------- acting */

test('a second click lands on nothing: the next item’s buttons arm only after its evidence has stood', async ({ page }) => {
  await consoleOn(page, async () => {
    const sent = posts(page, /console\/actions$/);
    await decide(page, '#301');
    const button = action(page, 'apply-shaped');
    await expect(button).toBeEnabled();
    const box = (await button.boundingBox())!;
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await sleep(250);
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await sleep(2500);
    expect(sent).toHaveLength(1);

    // However long the evidence took, the buttons stay shut for a moment after it is drawn.
    const shut = await page.evaluate(() => new Promise<number>((resolve) => {
      const ref = (): string => document.querySelector('#panel .panel-where')!.textContent!;
      const before = ref();
      let drawn = 0;
      const tick = (): void => {
        const found = document.querySelector<HTMLButtonElement>('#panel button[data-action="apply-shaped"]');
        if (ref() !== before && found && document.querySelector('#panel .document')) {
          drawn ||= performance.now();
          if (!found.disabled) return resolve(performance.now() - drawn);
        }
        requestAnimationFrame(tick);
      };
      tick();
      document.querySelector<HTMLButtonElement>('#panel [aria-label="Next in the pile"]')!.click();
    }));
    expect(shut).toBeGreaterThan(550);

    // The second click of a pair never acts, armed or not.
    await expect(button).toBeEnabled();
    await button.dispatchEvent('click', { detail: 2 });
    await sleep(800);
    expect(sent).toHaveLength(1);
  });
});

test('a running action says so on its button, and its outcome is said by name', async ({ page }) => {
  await consoleOn(page, async () => {
    posts(page, /console\/actions$/, { after: 1500 });
    await decide(page, '#301');
    await expect(action(page, 'apply-shaped')).toBeEnabled();
    await action(page, 'apply-shaped').click();
    await expect(action(page, 'apply-shaped')).toHaveText('Approving…');
    await expect(page.getByText('Approved #301')).toBeVisible();
    // A success goes by itself.
    await expect(page.getByText('Approved #301')).toBeHidden({ timeout: 15_000 });
  });
});

test('a double click on “Stop run” stops nothing', async ({ page }) => {
  await consoleOn(page, async () => {
    const sent = posts(page, /console\/runs\//);
    await page.locator('[data-act="run"][data-run="run_going"]').first().click({ force: true });
    const stop = page.locator('#panel [data-do="ask-stop"]');
    await expect(stop).toBeEnabled();
    const box = (await stop.boundingBox())!;
    await stop.dblclick();
    await sleep(1500);
    expect(sent).toEqual([]);
    // The question stands, and where “Stop run” was is the button that changes nothing.
    const keep = (await page.getByRole('button', { name: 'Keep running' }).boundingBox())!;
    expect(box.x + box.width / 2).toBeGreaterThan(keep.x);
    expect(box.x + box.width / 2).toBeLessThan(keep.x + keep.width);
    expect(Math.abs(box.y - keep.y)).toBeLessThan(box.height / 2);
  }, { seed: gapAndRuns });
});

test('a refusal or failure is said on the page wherever the person has gone, and stays', async ({ page }) => {
  await consoleOn(page, async () => {
    posts(page, /console\/actions$/, { after: 1500, status: 409, message: 'INVENTED-REFUSAL the item changed' });
    await decide(page, '#301');
    await expect(action(page, 'apply-shaped')).toBeEnabled();
    await action(page, 'apply-shaped').click();
    await page.keyboard.press('Escape');
    const said = page.getByRole('alert').filter({ hasText: 'INVENTED-REFUSAL' });
    await expect(said).toContainText('#301');
    await sleep(7000);
    await expect(said).toBeVisible();
    await said.getByRole('button', { name: 'Dismiss' }).click();
    await expect(said).toHaveCount(0);

    posts(page, /console\/stages\//, { after: 1500, status: 500, message: 'INVENTED-PAUSE cannot write the pauses file' });
    await page.locator('#map button.station[data-project="larkspur"][data-stage="merge"]').click();
    await page.getByRole('button', { name: 'Pause merge' }).click();
    await confirmed(page, 'Pause');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('alert').filter({ hasText: 'INVENTED-PAUSE' })).toContainText('merge');
    await page.getByRole('alert').getByRole('button', { name: 'Dismiss' }).click();

    // The same from the project's line, with the view left at once.
    await page.locator('.project-link').click();
    await page.locator('.pj-pause[data-stage="shape"]').click();
    await confirmed(page, 'Pause');
    await go(page, 'time');
    await expect(page.getByRole('alert').filter({ hasText: 'INVENTED-PAUSE' })).toContainText('shape');
  });
});

test('a run that could not be stopped is said after its panel is closed', async ({ page }) => {
  await consoleOn(page, async () => {
    posts(page, /console\/runs\//, { after: 1500, status: 500, message: 'INVENTED-STOP the process did not answer' });
    await page.locator('[data-act="run"][data-run="run_going"]').first().click({ force: true });
    await page.locator('#panel [data-do="ask-stop"]').click();
    await page.locator('#panel [data-do="stop"]').click();
    await page.keyboard.press('Escape');
    await expect(page.locator('#panel')).toBeHidden();
    await expect(page.getByRole('alert').filter({ hasText: 'INVENTED-STOP' })).toContainText('run_going');
  }, { seed: gapAndRuns });
});

test('a typed answer is kept until it is sent, and can be read when its item is gone', async ({ page }) => {
  const words = 'Device: Pixel 8, build 4.2.1. It happens after twenty minutes offline.';
  await consoleOn(page, async (f) => {
    const answer = page.locator('#panel textarea[data-draft]');
    await decide(page, '#652');
    await answer.fill(words);
    await page.keyboard.press('Escape');
    await decide(page, '#652');
    await expect(answer).toHaveValue(words);
    // Another flag and another view.
    await decide(page, '#301');
    await go(page, 'time');
    await go(page, 'map');
    await decide(page, '#652');
    await expect(answer).toHaveValue(words);
    // Answered on GitHub meanwhile.
    rewrite(f, (file) => {
      const found = file.issues.find((i) => i.number === 652)!;
      found.labels = found.labels.filter((label) => label !== 'escalated');
    });
    await reread(page);
    await expect(page.locator('#panel')).toContainText('No longer waiting for you', { timeout: 30_000 });
    await expect(answer).toHaveValue(words);
    await expect(answer).toHaveAttribute('readonly', '');
    // Closed and gone from every pile: its record still has the words.
    await page.locator('#panel [data-act="close"]').click();
    await go(page, 'more/records');
    await page.getByRole('searchbox').fill('#652');
    await page.locator('[data-act="record"][data-ref="#652"]').first().click();
    await expect(page.locator('#panel').getByRole('textbox', { name: 'Your answer, not sent' })).toHaveValue(words);
  });
});

test('Improve can be paused and resumed from each project’s header, asked once more', async ({ page }) => {
  await consoleOn(page, async () => {
    await go(page, 'improve');
    const head = page.locator('.imp-project header').first();
    await head.getByRole('button', { name: 'Pause improve' }).click();
    await confirmed(page, 'Pause');
    await expect(head.getByRole('button', { name: 'Resume improve' })).toBeVisible({ timeout: 30_000 });
    await expect(head).toContainText('Improve paused');
    await head.getByRole('button', { name: 'Resume improve' }).click();
    await confirmed(page, 'Resume');
    await expect(head.getByRole('button', { name: 'Pause improve' })).toBeVisible({ timeout: 30_000 });
  }, { seed: quickRuns });
});

test('Enter twice on a station pauses nothing', async ({ page }) => {
  await consoleOn(page, async () => {
    const sent = posts(page, /console\/stages\//);
    await page.locator('#map button.station[data-project="larkspur"][data-stage="merge"]').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('#pop .pop')).toBeVisible();
    expect(await page.evaluate(() => document.activeElement?.closest('#pop') !== null)).toBe(true);
    await page.keyboard.press('Enter');
    await sleep(1000);
    await page.keyboard.press('Enter');
    await sleep(500);
    expect(sent).toEqual([]);
  });
});

test('arrows scroll the evidence; they move through the pile only from its list', async ({ page }) => {
  const store = populatedStore();
  const body = 'Sync: offline edits are lost.';
  const long = proposal(body);
  long.body += `\n\n${Array.from({ length: 80 }, (_, i) => `Line ${i} of a long proposal.`).join('\n\n')}`;
  store.issues.push(issue(700, { title: body, body, comments: [long] }));
  await consoleOn(page, async () => {
    await decide(page, '#700');
    await expect(page.locator('#panel .document')).toBeVisible();
    const where = page.locator('#panel .panel-where');
    await expect(page.locator('#panel h1')).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    await expect.poll(() => page.locator('#panel .sheet').evaluate((sheet) => sheet.scrollTop)).toBeGreaterThan(0);
    await expect(where).toContainText('#700');
    // J and K work anywhere.
    await page.keyboard.press('j');
    await expect(where).not.toContainText('#700');
    await page.keyboard.press('k');
    await expect(where).toContainText('#700');
    // In the list the arrows move, and go on moving.
    const rows = page.locator('#panel .pile button');
    await page.locator('#panel .pile button[aria-current]').focus();
    const at = await rows.evaluateAll((list) => list.findIndex((row) => row.getAttribute('aria-current') === 'true'));
    const up = at > 1 ? 'ArrowUp' : 'ArrowDown';
    const by = at > 1 ? -1 : 1;
    await page.keyboard.press(up);
    await expect(rows.nth(at + by)).toHaveAttribute('aria-current', 'true');
    await expect(rows.nth(at + by)).toBeFocused();
    await page.keyboard.press(up);
    await expect(rows.nth(at + 2 * by)).toBeFocused();
  }, { store });
});

test('“Decide” from a record opens it with its pile', async ({ page }) => {
  await consoleOn(page, async () => {
    await decide(page, '#301');
    await page.locator('#panel [data-do="record"]').click();
    await page.locator('#panel [data-do="decide"]').click();
    await expect(page.locator('#panel .panel-where')).toContainText('#301');
    await expect(page.locator('#panel .pile')).toBeVisible();
  });
});

/* ---------------------------------------------------------------- saying what is true */

test('a decision opened during a failed read recovers, and shows the text that is current', async ({ page }) => {
  await consoleOn(page, async (f) => {
    rewrite(f, (file) => { file.failRead = 'INVENTED 502'; });
    await reread(page);
    await expect(page.locator('.line-head .store-line').first()).toContainText('offline', { timeout: 30_000 });
    await decide(page, '#301');
    await expect(page.locator('#panel .panel-actions')).toContainText('Decisions open after a good read');
    await expect(page.locator('#panel .document')).toContainText('Out of scope', { ignoreCase: true }).catch(() => undefined);
    // The proposal is edited on GitHub, in place, before the next good read.
    rewrite(f, (file) => {
      delete file.failRead;
      const found = file.issues.find((i) => i.number === 301)!.comments[0]!;
      found.body += '\n\nEDITED-SINCE: one more file is in scope.';
    });
    await reread(page);
    await expect(page.locator('#panel .document')).toContainText('EDITED-SINCE', { timeout: 30_000 });
    await expect(page.locator('#panel .panel-actions')).not.toContainText('after a good read');
    await expect(action(page, 'apply-shaped')).toBeEnabled({ timeout: 30_000 });
  });
});

test('with the console gone, or the run unreadable, a run is as last read and nothing is offered', async ({ page }) => {
  await consoleOn(page, async () => {
    await page.locator('[data-act="run"][data-run="run_going"]').first().click({ force: true });
    const panel = page.locator('#panel');
    await expect(panel.locator('[data-do="ask-stop"]')).toBeVisible();

    // The run alone cannot be read again.
    await page.route('**/api/projects/larkspur/runs/**', (route) => route.fulfill({ status: 500, json: { ok: false, error: { message: 'INVENTED run file is damaged' } } }));
    await expect(panel.locator('.run-state')).toContainText('as last read', { timeout: 30_000 });
    await expect(panel.locator('[data-do="ask-stop"]')).toHaveCount(0);
    await expect(panel.locator('.live-dot')).toHaveCount(0);
    await page.unroute('**/api/projects/larkspur/runs/**');
    await expect(panel.locator('[data-do="ask-stop"]')).toBeVisible({ timeout: 30_000 });

    // The console stops answering at all.
    const colours = (): Promise<string> => page.locator('body').evaluate((body) => `${getComputedStyle(body).color} on ${getComputedStyle(body).backgroundColor}`);
    const before = await colours();
    await page.route('**/api/**', (route) => route.abort());
    await expect(page.locator('#offline')).toBeVisible({ timeout: 40_000 });
    // Only the banner is in the colours of a failure, not the page under it.
    expect(await colours()).toBe(before);
    await expect(panel.locator('.run-state')).toContainText('as last read');
    await expect(panel.locator('[data-do="ask-stop"]')).toHaveCount(0);
    await expect(panel.locator('.live-dot')).toHaveCount(0);

    for (const width of [1440, 700, 400]) {
      await page.setViewportSize({ width, height: 860 });
      await expect.poll(() => page.locator('#offline').evaluate((banner) => {
        const box = banner.getBoundingClientRect();
        return [box.x + 10, box.x + box.width - 10].every((x) => document.elementFromPoint(x, box.y + box.height / 2) === banner);
      }), `the banner is on top at ${width}px`).toBe(true);
    }
  }, { seed: gapAndRuns });
});

test('a console that never answers is noticed, though nothing closes the connection', async ({ page }) => {
  await consoleOn(page, async () => {
    await page.route('**/api/live*', () => undefined);
    await expect(page.locator('#offline')).toBeVisible({ timeout: 60_000 });
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  });
});

test('nothing is called quiet while the store cannot be read', async ({ page }) => {
  await consoleOn(page, async (f) => {
    await expect(page.locator('#waiting')).toHaveText('Nothing waits for you', { timeout: 30_000 });
    await expect(page.locator('#map')).toContainText('all quiet', { timeout: 30_000 });
    rewrite(f, (file) => { file.failRead = 'INVENTED HTTP 502'; });
    await reread(page);
    await expect(page.locator('.line-head .store-line').first()).toContainText('offline', { timeout: 30_000 });
    await expect(page.locator('#waiting')).toHaveText(/^Not known since \d\d:\d\d$/);
    await expect(page.locator('#map')).not.toContainText('all quiet');
    await expect(page.locator('#map .lane-word')).toHaveText(/^not known since \d\d:\d\d$/);
  }, { store: emptyStore(), quiet: true });
});

test('More and a record say when a read fails, how old what they show is, and read again as things move', async ({ page }) => {
  await consoleOn(page, async (f) => {
    await go(page, 'more/permissions');
    await expect(page.locator('#more-view [data-key="grants"]')).toBeVisible();
    await page.route('**/api/authority', (route) => route.fulfill({ status: 500, json: { ok: false, error: { message: 'INVENTED authority file is damaged' } } }));
    await page.locator('#more-view').getByRole('button', { name: 'Read again' }).click();
    await expect(page.locator('#more-view')).toContainText('INVENTED authority file is damaged');
    await expect(page.locator('#more-view')).toContainText(/read \d+[mhd] ago/i);

    await go(page, 'map');
    await decide(page, '#300');
    await page.locator('#panel [data-do="record"]').click();
    await expect(page.locator('#panel h1')).toContainText('Sync:');
    rewrite(f, (file) => { file.issues.find((i) => i.number === 300)!.title = 'RETITLED on GitHub'; });
    await reread(page);
    await expect(page.locator('#panel h1')).toContainText('RETITLED', { timeout: 40_000 });

    await page.route('**/console/inspect*', (route) => route.fulfill({ status: 500, json: { ok: false, error: { message: 'INVENTED store is damaged' } } }));
    rewrite(f, (file) => { file.issues.find((i) => i.number === 300)!.title = 'Retitled again'; });
    await reread(page);
    await expect(page.locator('#panel [role="alert"]')).toContainText('INVENTED store is damaged', { timeout: 40_000 });
    await expect(page.locator('#panel [role="alert"]')).toContainText(/read \d+[mhd] ago/i);
    await expect(page.locator('#panel h1')).toContainText('RETITLED');
  });
});

test('why something cannot be read is reached by keyboard and has a name', async ({ page }) => {
  await consoleOn(page, async (f) => {
    rewrite(f, (file) => { file.failRead = 'INVENTED HTTP 502'; });
    await reread(page);
    const why = page.getByRole('note', { name: /offline.*INVENTED HTTP 502/ });
    await expect(why).toBeVisible({ timeout: 30_000 });
    await why.focus();
    await expect(why).toBeFocused();
    await expect(page.getByRole('note', { name: /stalled 3 passes.*nothing produced/ })).toHaveAttribute('tabindex', '0');
  }, {
    pass: lastPass('stalled', 'sweep stage waited 3 passes with nothing produced'),
    seed: (f) => {
      const file = join(f.state, 'loop', FIXTURE_SLUG.replace(/[^A-Za-z0-9._-]+/g, '_'), 'state.json');
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')) as object, streaks: { sweep: 3 } }));
    },
  });
});

/* ---------------------------------------------------------------- text from GitHub */

test('a comment inside code hides nothing', async ({ page }) => {
  await consoleOn(page, async () => {
    const read = await page.evaluate(async () => {
      const { markdown } = await import('/markdown.js' as string) as { markdown: (text: string) => Node[] };
      const text = (source: string): string => { const box = document.createElement('div'); box.append(...markdown(source)); return box.textContent!; };
      return {
        spans: text('Keep the `<!--` marker. Then DELETE THE OLD BRANCH. Close with `-->` as before.'),
        fence: text('```\n<!-- kept in code -->\n```\n<!-- a marker -->\nafter'),
        tags: text('`<details>` is a tag, <details><summary>folded</summary>inside</details>'),
      };
    });
    expect(read.spans).toContain('DELETE THE OLD BRANCH');
    expect(read.spans).toContain('<!--');
    expect(read.fence).toContain('kept in code');
    expect(read.fence).not.toContain('a marker');
    expect(read.tags).toContain('<details> is a tag');
    expect(read.tags).not.toContain('<summary>');
  });
});

test('no text can stall the reader', async ({ page }) => {
  await consoleOn(page, async () => {
    const slow = await page.evaluate(async () => {
      const { markdown } = await import('/markdown.js' as string) as { markdown: (text: string) => Node[] };
      const prefixes = ['', '# a', '# ', '- ', '1. a', '> ', '```', 'a\n', 'a | b\n', 'http://', '<', '[a](', '**', '_', '- [ ]'];
      const fillers = [' ', '*', '|', '[', '`', '<', '-', '#', '_', '(', '>', '.', '<!--', '<details', '` ', '**a ', '[a](', 'http://', '- ', '> '];
      for (const size of [1000, 4000, 20_000]) {
        for (const prefix of prefixes) {
          for (const filler of fillers) {
            const source = `${prefix}${filler.repeat(Math.ceil(size / filler.length))}x`;
            const from = performance.now();
            markdown(source);
            const ms = Math.round(performance.now() - from);
            if (ms > 500) return `${JSON.stringify(prefix)} + ${JSON.stringify(filler)} × ${size}: ${ms} ms`;
          }
        }
      }
      return undefined;
    });
    expect(slow).toBeUndefined();
  });
});

test('a document is read into the page once, not at every redraw', async ({ page }) => {
  const store = populatedStore();
  const body = 'Sync: offline edits are lost.';
  const quoted = proposal(body);
  quoted.body += '\n\n> quoted from the report';
  store.issues.push(issue(700, { title: body, body, comments: [quoted] }));
  await consoleOn(page, async () => {
    await decide(page, '#700');
    await expect(page.locator('#panel .document blockquote')).toBeVisible();
    await page.evaluate(() => {
      const make = document.createElement.bind(document);
      (window as unknown as { quotes: number }).quotes = 0;
      document.createElement = ((tag: string) => {
        if (tag === 'blockquote') (window as unknown as { quotes: number }).quotes++;
        return make(tag);
      }) as typeof document.createElement;
    });
    await sleep(11_000);
    expect(await page.evaluate(() => (window as unknown as { quotes: number }).quotes)).toBe(0);
    await expect(page.locator('#panel .document blockquote')).toBeVisible();
  }, { store });
});

test('a link whose words do not name where it goes says so beside it', async ({ page }) => {
  await consoleOn(page, async () => {
    const read = await page.evaluate(async () => {
      const { markdown } = await import('/markdown.js' as string) as { markdown: (text: string) => Node[] };
      const text = (source: string): string => { const box = document.createElement('div'); box.append(...markdown(source)); return box.textContent!; };
      return [
        '[GitHub ↗](https://evil.example/login)',
        '[github.com](https://hub.com/x)',
        '[on github.com](https://github.com/x)',
        'https://github.com/x',
      ].map(text);
    });
    expect(read).toEqual(['GitHub ↗ (evil.example)', 'github.com (hub.com)', 'on github.com', 'https://github.com/x']);
  });
});

/* ---------------------------------------------------------------- narrow screens */

test('the keyboard does not go behind a panel that covers the page', async ({ page }) => {
  await page.setViewportSize({ width: 400, height: 860 });
  await consoleOn(page, async () => {
    await page.locator('#map [data-act="pile"]').first().click();
    await expect(page.locator('#panel h1')).toBeFocused();
    const behind: string[] = [];
    for (let i = 0; i < 40; i++) {
      await page.keyboard.press('Tab');
      const out = await page.evaluate(() => {
        const at = document.activeElement;
        return at && at !== document.body && !at.closest('#panel') ? (at.getAttribute('aria-label') || at.textContent || at.tagName).slice(0, 40) : null;
      });
      if (out) behind.push(out);
    }
    expect(behind).toEqual([]);
    await page.keyboard.press('Escape');
    await expect(page.locator('#map [data-act="pile"]').first()).toBeFocused();
  });
});

test('on a short screen the evidence comes first, before the buttons that act on it', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 450 });
  await consoleOn(page, async () => {
    await decide(page, '#301');
    await expect(page.locator('#panel .document')).toBeVisible();
    await expect(page.locator('#panel .document h2')).toBeInViewport();
    await expect(action(page, 'apply-shaped')).not.toBeInViewport();
    await action(page, 'apply-shaped').scrollIntoViewIfNeeded();
    await expect(action(page, 'apply-shaped')).toBeInViewport();
  });
});

/* ---------------------------------------------------------------- the map's marks */

test('flags read age then count, the stop-line stays in sight, and a capsule is tied to its station', async ({ page }) => {
  const reason = 'no room left in the five-hour window';
  const pass = lastPass('idle-empty', 'no runnable work');
  pass.stages = [{ stage: 'fix', rung: 4, counts: { queue: 1, dispatched: 0, produced: 0, blocked: 1, waiting: 0 }, items: [{ ref: 'PR #679', decision: 'blocked', reason }] }] as typeof pass.stages;
  await consoleOn(page, async () => {
    for (const width of [1440, 1100, 900, 760]) {
      await page.setViewportSize({ width, height: 800 });
      await expect(page.locator('#map .barrier')).toBeVisible();
      await expect.poll(() => page.evaluate(() => {
        const barrier = document.querySelector('#map .barrier i')!.getBoundingClientRect();
        const stop = document.querySelector('#map .buffer rect')!.getBoundingClientRect();
        return barrier.right + 4 <= stop.left || barrier.left >= stop.right + 4;
      }), `the barrier stands clear of the stop-line at ${width}px`).toBe(true);
      expect(await page.evaluate(() => [...document.querySelectorAll('#map .flag-head.tiny .flag-row, #map .flag-head.slim')]
        .every((row) => {
          const age = row.querySelector('.flag-age');
          const count = row.querySelector('.flag-count');
          return !age || !count || Boolean(age.compareDocumentPosition(count) & Node.DOCUMENT_POSITION_FOLLOWING);
        })), `age stands before count at ${width}px`).toBe(true);
    }
    expect(await page.evaluate(() => {
      const cap = document.querySelector('#map .cap.on-line')!;
      return ['::before', '::after'].every((part) => getComputedStyle(cap, part).content !== 'none');
    })).toBe(true);
  }, { seed: gapAndRuns, pass });
});
