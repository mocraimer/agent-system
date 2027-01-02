/** What the operator does from start to finish, over the real command layer with a fake runtime. */
import { expect, test } from '@playwright/test';
import { createCoordinatorCommands, recoverUnsettled } from '../dist/commands.js';
import { listReservations } from '../dist/core/admission.js';
import { createGrant } from '../dist/core/authority.js';
import { listRuns } from '../dist/core/run.js';
import { getScorecard } from '../dist/eval/scorecard.js';
import { FileStore } from '../dist/console/file-store.js';
import { card, FIXTURE_SLUG } from '../dist/console/testkit.js';
import { GitRepo } from '../dist/loop/git.js';
import { runPass } from '../dist/loop/pass.js';
import { FakeCommands, fixtureRules } from '../dist/loop/testkit.js';
import { journeyStore, OPERATOR, type ConsoleFixture } from './console-fixture.js';
import { action, decide, inProcess, stored } from './console-page.js';

const ACTOR = { kind: 'operator' as const, id: OPERATOR };
const lastWrite = (f: ConsoleFixture) => stored(f).writes.at(-1);

test.use({ viewport: { width: 1440, height: 900 } });

test('every kind of decision goes through the command layer from the panel', async ({ page }) => {
  test.setTimeout(180_000);
  const { store, failingHead } = journeyStore();
  await inProcess(async (f, url, fake) => {
    fake.failing.add(failingHead);
    createGrant(ACTOR, {
      repos: [FIXTURE_SLUG], workClasses: ['loop-merge'], triggerSources: [`agentsys-loop:${FIXTURE_SLUG}`], actions: ['merge-dev', 'review'],
      runtimes: ['claude-local'], profiles: ['default'], perTask: { maxAttempts: 3, maxConcurrentRuns: 1, maxPaidCallUsd: 1 },
      aggregate: { maxDispatchesPerWindow: 20, windowHours: 24, maxConcurrentRuns: 1 }, reason: 'journey fixture',
    });
    await page.goto(url);
    const said = async (ref: string) => {
      await expect(page.locator('#notices [role="status"]').filter({ hasText: ref }).first()).toBeVisible({ timeout: 30_000 });
      await page.keyboard.press('Escape');
    };

    // with an explicit verdict on the proposal's scorecard
    await decide(page, '#318');
    await page.locator('#panel .verdict summary').click();
    await page.locator('#panel select[name="verdict"]').selectOption('accepted');
    await page.locator('#panel input[name="reason"]').fill('a clean proposal');
    await action(page, 'apply-shaped').click();
    await said('#318');
    expect(lastWrite(f)).toMatchObject({ kind: 'add-labels', target: 318, detail: 'shaped' });
    expect(getScorecard('card_loop-shape-318-aa')?.feedback).toMatchObject({ verdict: 'accepted', by: OPERATOR, reason: 'a clean proposal' });

    await decide(page, '#301');
    await action(page, 'close-not-planned').click();
    await said('#301');
    expect(lastWrite(f)).toMatchObject({ kind: 'close', target: 301, detail: 'not planned' });

    // An auto grant needs an assessment of the queue as it is now.
    const rules = fixtureRules();
    const repo = new GitRepo(f.repo);
    const fileStore = new FileStore(f.storeFile);
    const assessment = rules.decide({ issues: await fileStore.listOpenIssues(), effortLabel: 'effort:backlog', dependencyStates: {}, devHead: await repo.revParse('origin/dev'), priorComment: null });
    await fileStore.createComment(640, `${rules.MARKER}\n${rules.renderFingerprint(assessment.fingerprint)}\n\n#623 is ready to grant.`);
    await decide(page, '#623');
    // The evidence may predate the assessment: the person asks for the store to be read again.
    const reread = page.locator('#panel [data-do="refresh"]');
    await expect(async () => {
      // Given the moment it takes to arm; still shut after it, the evidence is what shuts it.
      await expect(action(page, 'apply-auto')).toBeEnabled({ timeout: 2000 }).catch(async (error: unknown) => {
        await reread.first().click({ timeout: 2000 });
        throw error;
      });
    }).toPass({ timeout: 60_000 });
    await action(page, 'apply-auto').click();
    await said('#623');
    expect(lastWrite(f)).toMatchObject({ kind: 'add-labels', target: 623, detail: 'auto' });

    await decide(page, '#660');
    await action(page, 'release-claim').click();
    await said('#660');
    expect(lastWrite(f)).toMatchObject({ kind: 'unassign', target: 660, detail: 'someone-else' });

    await decide(page, '#690');
    await action(page, 'dismiss-fault').click();
    await said('#690');
    expect(stored(f).writes.slice(-2).map((w) => w.kind)).toEqual(['comment', 'close']);

    await decide(page, '#652');
    await page.locator('#panel textarea[data-draft]').fill('Use the emulator fixture in tests/rules, not a live project.');
    await action(page, 'answer-escalation').click();
    await said('#652');
    const answered = stored(f).writes.slice(-2);
    expect(answered.map((w) => w.kind)).toEqual(['comment', 'remove-label']);
    expect(answered[0]!.detail).toContain('Use the emulator fixture');

    await decide(page, '#637');
    await action(page, 'close-completed').click();
    await said('#637');
    expect(lastWrite(f)).toMatchObject({ kind: 'close', target: 637, detail: 'completed' });

    // A pull request the loop would merge by itself has no flag: it is merged now from its card on the project,
    // through the merge stage, which runs check-pr and merges.
    const fromProject = async (ref: string) => {
      await page.locator('.project-link').click();
      await page.locator(`[data-key="card-${ref}"]`).click();
      await expect(page.locator('#panel header')).toContainText(ref);
    };
    await fromProject('PR #702');
    await action(page, 'merge').click();
    await said('PR #702');
    expect(lastWrite(f)).toMatchObject({ kind: 'merge', target: 702 });

    // a refusal is shown as the coordinator worded it, and nothing is merged
    await page.evaluate(() => { window.location.hash = 'map'; });
    await fromProject('PR #704');
    await action(page, 'merge').click();
    await expect(page.locator('#panel .refusal')).toContainText('check-pr did not pass', { timeout: 30_000 });
    expect(lastWrite(f)).toMatchObject({ kind: 'merge', target: 702 });
  }, { store, cards: [card('card_loop-shape-318-aa', { stage: 'shape', item: '#318', workType: 'chore', wrote: 'comment 1' })] });
});

test('pause a stage on the project, then stop a run from its panel and dispatch it again', async ({ page }) => {
  test.setTimeout(120_000);
  await inProcess(async (f, url, fake) => {
    const grant = createGrant(ACTOR, {
      repos: [FIXTURE_SLUG], workClasses: ['loop-sweep'], triggerSources: [`agentsys-loop:${FIXTURE_SLUG}`], actions: ['author-changes', 'push-branch', 'open-pr'],
      runtimes: ['claude-local'], profiles: ['default'], perTask: { maxAttempts: 3, maxConcurrentRuns: 1, maxPaidCallUsd: 1 },
      aggregate: { maxDispatchesPerWindow: 20, windowHours: 24, maxConcurrentRuns: 1 }, reason: 'journey fixture',
    });
    await page.goto(url);
    await page.locator('.project-link').click();
    const pause = page.locator('.pj-pause[data-stage="shape"]').first();
    await pause.click();
    await page.locator('[data-do="pause-yes"]').click();
    await expect(pause).toHaveClass(/\bon\b/);
    // The next pass logs it and dispatches nothing from the stage.
    const passWith = async () => {
      const loop = new FakeCommands();
      const lines: string[] = [];
      await runPass({ repo: new GitRepo(f.repo), store: new FileStore(f.storeFile), commands: loop, log: (l: string) => lines.push(l) }, { dryRun: false, stages: ['shape'] });
      return { lines, shapes: loop.dispatched.filter((d) => d.workClass === 'loop-shape').length };
    };
    const paused = await passWith();
    expect(paused.lines.some((l) => l.includes(`shape stage paused by operator ${OPERATOR}`))).toBe(true);
    expect(paused.shapes).toBe(0);
    await pause.click();
    await page.locator('[data-do="pause-yes"]').click();
    await expect(pause).not.toHaveClass(/\bon\b/);
    const resumed = await passWith();
    expect(resumed.lines.some((l) => l.includes('paused by operator'))).toBe(false);
    expect(resumed.shapes).toBeGreaterThan(0);

    fake.block = true;
    const commands = createCoordinatorCommands(() => fake);
    const inFlight = commands.dispatch({
      taskId: 'loop-sweep-900', repo: FIXTURE_SLUG, workClass: 'loop-sweep', runtime: 'claude-local', profile: 'default',
      actions: ['author-changes', 'push-branch', 'open-pr'], prBase: 'dev', triggerSource: `agentsys-loop:${FIXTURE_SLUG}`,
      prompt: 'Invoke run-ticket for ticket 900.', repoPath: f.repo, settings: { model: 'model-sweep', effort: 'low' },
      estimate: { fiveHourPercent: 1, weeklyPercent: 1, basis: 'operator-bound', uncertaintyPercent: 1, detail: 'journey bound' }, entry: 'prompt',
    });
    await expect.poll(() => listRuns().find((r) => r.taskId === 'loop-sweep-900')?.status).toBe('running');
    const first = listRuns().find((r) => r.taskId === 'loop-sweep-900')!;
    await page.evaluate(() => { window.location.hash = 'map'; });
    await page.locator(`[data-act="run"][data-run="${first.id}"]`).first().click({ timeout: 30_000 });
    await page.locator('#panel [data-do="ask-stop"]').click();
    await page.locator('#panel [data-do="stop"]').click();
    expect((await inFlight).outcome.kind).toBe('checks-failed');
    expect(getScorecard('card_loop-sweep-900')?.stops).toEqual([expect.objectContaining({ runId: first.id, by: OPERATOR })]);
    await recoverUnsettled(undefined, () => fake);
    expect(listReservations().filter((r) => r.runId === first.id && r.state !== 'released')).toEqual([]);
    expect(getScorecard('card_loop-sweep-900')?.finalStatus).toBe('checks-failed');

    fake.block = false;
    await page.locator('#panel [data-do="redispatch"]').click({ timeout: 30_000 });
    await expect(page.locator('#notices')).toContainText(`Dispatched ${first.id} again`, { timeout: 30_000 });
    await expect.poll(() => listRuns().filter((r) => r.taskId === 'loop-sweep-900').map((r) => r.status).sort()).toEqual(['checks-failed', 'completed']);
    expect(fake.dispatched.filter((d) => d.taskId === 'loop-sweep-900').map((d) => d.task)).toEqual(['Invoke run-ticket for ticket 900.', 'Invoke run-ticket for ticket 900.']);
    // The same task under the same grant, as a new run.
    expect(listRuns().filter((r) => r.taskId === 'loop-sweep-900').map((r) => r.authority.id)).toEqual([grant.id, grant.id]);
  });
});
