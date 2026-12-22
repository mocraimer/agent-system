/**
 * The pictures in docs/console-screens/, over an invented repository with a few
 * days of invented work. They are written to test-results/console-screens/;
 * docs/CONTROL-UI.md has the command that copies them.
 */
import { test, type Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { card, FIXTURE_SLUG } from '../dist/console/testkit.js';
import { thisMachine } from '../dist/core/proc.js';
import { fixtureCards, type ConsoleFixture } from './console-fixture.js';
import { consoleOn, decide, go, live, rewrite } from './console-page.js';

test.use({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const iso = (at: number): string => new Date(at).toISOString();
const key = FIXTURE_SLUG.replace(/[^A-Za-z0-9._-]+/g, '_');

const write = (path: string, value: unknown): void => writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));

/** The same numbers each time. */
let state = 7;
const random = (): number => (state = (state * 48_271) % 2_147_483_647) / 2_147_483_647;

/** Model, effort and usual minutes of each stage's runs. */
const SETTINGS: Array<[string, string, string, number]> = [
  ['shape', 'claude-opus-5-5', 'medium', 7], ['shape', 'claude-sonnet-5-6', 'medium', 4], ['assess', 'claude-sonnet-5-6', 'high', 3],
  ['sweep', 'claude-sonnet-5-6', 'high', 22], ['sweep', 'claude-opus-5-5', 'medium', 31], ['review', 'claude-opus-5-5', 'high', 11], ['fix', 'claude-sonnet-5-6', 'medium', 12],
];

function run(f: ConsoleFixture, id: string, [stage, model, effort]: [string, string, string, number], item: string, start: number, more: object): void {
  const settings = { model, effort };
  write(join(f.state, 'runs', `${id}.json`), {
    id, taskId: id, attempt: 1, repo: FIXTURE_SLUG, runtime: 'claude-local', startedAt: iso(start), workClass: `loop-${stage}`, runtimeDispatched: true,
    authority: { type: 'grant', id: 'grant_fixture', version: 1 }, limits: { maxAttempts: 2, maxConcurrentRuns: 3, maxPaidCallUsd: 0 }, profile: 'default', actions: ['review'],
    settings: { requested: settings, resolved: settings, observed: settings }, loop: { stage, item, workType: 'chore' }, ...more,
  });
}

function days(f: ConsoleFixture): void {
  const now = Date.now();
  const loop = join(f.state, 'loop', key);
  for (const dir of [loop, ...['runs', 'locks', 'usage-readings'].map((name) => join(f.state, name))]) mkdirSync(dir, { recursive: true });
  const machine = thisMachine();
  write(join(loop, 'armed.json'), { slug: FIXTURE_SLUG, repoPath: f.repo, intervalSeconds: 600 });
  write(join(f.state, 'locks', `loop-${key}.pid`), { ...machine, pid: process.pid, startedAt: iso(now - 72 * HOUR) });

  write(join(loop, 'passes.log'), Array.from({ length: 140 }, (_, i) => {
    const id = `pass_${i}`;
    const roll = random();
    const [result, why, started] = roll < 0.5 ? ['idle-empty', 'every stage’s queue was empty', 0] : roll < 0.9 ? ['progress', 'shape 1/1 produced', 1 + Math.floor(random() * 2)] : ['blocked', 'sweep: not enough subscription room', 0];
    return `pass ${id} on ${FIXTURE_SLUG} started ${iso(now - (140 - i) * 10 * MINUTE)}\n== shape (rung 1) queue=${started} dispatched=${started} \npass ${id}: ${result} — ${why}\n`;
  }).join(''));

  for (let i = 0; i < 150; i++) {
    const settings = SETTINGS[Math.floor(random() * SETTINGS.length)]!;
    const [stage, model, effort, minutes] = settings;
    const start = now - random() * 72 * HOUR - HOUR;
    const ended = iso(start + minutes * MINUTE * (0.5 + random()));
    run(f, `run_${i}`, settings, `#${300 + (i % 30)}`, start, {
      status: 'completed', endedAt: ended, timing: { dispatchStartedAt: iso(start), providerEndedAt: ended },
      // Most runs are confirmed by what they delivered.
      ...(random() < 0.9 ? { delivery: { status: 'delivered', source: 'runtime', verifiedAt: ended } } : {}),
    });
    const said = random();
    const tier = { model, effort };
    write(join(f.state, 'scorecards', `card_${i}.json`), card(`card_${i}`, { stage: stage as 'sweep', item: `#${300 + (i % 30)}`, workType: 'chore' }, {
      repo: FIXTURE_SLUG, runIds: [`run_${i}`], createdAt: iso(start), settings: { requested: tier, resolved: tier, observed: tier },
      ...(said < 0.35 ? { feedback: { verdict: said < 0.25 ? 'accepted' : said < 0.3 ? 'rework-needed' : 'rejected', by: 'octocat', at: ended, reason: 'invented' } } : {}),
    }));
  }

  const going = (id: string, settings: (typeof SETTINGS)[number], item: string, ago: number): void =>
    run(f, id, settings, item, now - ago, { status: 'running', dispatchOwner: { ...machine, pid: process.pid }, timing: { dispatchStartedAt: iso(now - ago) } });
  going('run_going', SETTINGS[3]!, '#636', 9 * MINUTE);
  going('run_reviewing', SETTINGS[5]!, 'PR #679', 3 * MINUTE);

  // A reading an hour for three days; the five-hour window climbs and falls to nothing at its reset.
  for (const [subscription, windows] of [['claude-max', [['five-hour', 38], ['weekly', 27]]], ['openai-codex', [['weekly', 14]]]] as const) {
    for (let i = 72; i >= 0; i--) {
      const at = now - i * HOUR - 2 * MINUTE;
      write(join(f.state, 'usage-readings', `${subscription}-${iso(at).replace(/[:.]/g, '-')}.json`), {
        subscriptionId: subscription, observedAt: iso(at), source: 'invented',
        windows: windows.map(([kind, used]) => ({
          kind, vendorLabel: kind,
          usedPercent: Math.round(used * (kind === 'five-hour' ? (((72 - i) % 5) + 1) / 3 : 1 - i / 100)),
          resetsAt: iso(now + (kind === 'five-hour' ? 2 : 60) * HOUR),
        })),
      });
    }
  }
}

/** An invented proposal worth reading, on the item the picture of Decide shows. */
const PROPOSAL = `## Problem
Two devices can edit one collection while offline. The one that reconnects last overwrites the other, and what the first reader changed is gone without a word.

## Proposed change
- Keep a log of changes to each collection on each device.
- On reconnect, apply both logs: what each added or removed is kept.
- Where both renamed the collection, keep the newer name and show the older one in its history.

## Done when
1. Two offline devices that add different articles both keep them after reconnecting.
2. An article removed on one device stays removed.
3. A test runs the two-device case.`;

function proposed(f: ConsoleFixture): void {
  rewrite(f, (file) => {
    const drafts = file.snapshot.issues.find((i) => i.number === 300)!.comments;
    for (const draft of drafts) draft.body = draft.body.replace('the draft', PROPOSAL);
  });
}

const picture = async (page: Page, name: string): Promise<void> => {
  await page.mouse.move(0, 0);
  // The slide of a panel and a first layout are over, and buttons just drawn have armed.
  await page.waitForTimeout(1500);
  await page.screenshot({ path: join('test-results', 'console-screens', `${name}.png`) });
};

test('the pictures in the documents', async ({ page }) => {
  await consoleOn(page, async () => {
    await page.locator('#map .cap[data-run="run_going"]').waitFor();
    await page.locator('#band .past').first().waitFor();
    await picture(page, 'map');
    await decide(page, '#300');
    await page.locator('#panel .document h2').first().waitFor();
    await picture(page, 'decide');
    await page.keyboard.press('Escape');
    await page.locator('#map .cap[data-run="run_going"]').click();
    await page.locator('#panel .elapsed').waitFor();
    await picture(page, 'run');
    await page.keyboard.press('Escape');
    await go(page, 'time');
    await page.getByRole('button', { name: '3 days', exact: true }).click();
    await page.locator('#time-view .t-run, #time-view [data-do="zoom"]').first().waitFor();
    await picture(page, 'time');
    await go(page, 'improve');
    await page.locator('#improve-view section').first().waitFor();
    await picture(page, 'improve');
    await go(page, `project/${encodeURIComponent((await live(page)).projects[0]!.id)}`);
    await page.locator('.pj-columns').waitFor();
    await picture(page, 'project');
  }, { seed: (f) => { days(f); proposed(f); }, cards: fixtureCards() });
});
