/**
 * The product's core loop through the real UI, in isolation mode (fresh backend, token from Supabase Auth):
 * onboarding -> start session -> converse -> refresh persistence -> end -> debrief.
 */
import { test, expect, evidence, bodyText, injectSession } from '../lib/fixtures';
import { provisionIsolatedUsers, psql, type TestUser } from '../lib/stack';
import { BACKEND_LOG } from '../lib/env';
import { readFileSync } from 'node:fs';

test.describe.configure({ mode: 'serial' });
let U: TestUser;
let sessionId = '';

test.beforeAll(async () => { [U] = await provisionIsolatedUsers(['journey']); });
test.beforeEach(async ({ context }) => { await injectSession(context, U.session); });

test('onboarding: empty fields block "Get started", valid input lands on home', async ({ page, diag }) => {
  await page.goto('/', { waitUntil: 'networkidle' });
  await expect(page.getByText('Get started', { exact: true })).toBeVisible();
  await page.getByText('Get started', { exact: true }).click();
  await page.waitForTimeout(1000);
  await evidence(page, 'VAL-onboarding-empty');
  expect(page.url()).not.toContain('/home');
  const fields = page.locator('textarea, input');
  await fields.nth(0).fill('Dispatch scheduling software for small logistics companies');
  await fields.nth(1).fill('Operations managers at 20-100 person trucking firms');
  await page.getByText('Skeptical', { exact: true }).click();
  await page.getByText('Get started', { exact: true }).click();
  await expect(page.getByText('Start your first practice session')).toBeVisible({ timeout: 30_000 });
  await evidence(page, 'OK-home-after-onboarding');
  expect(diag.pageErrors).toEqual([]);
});

test('start a session, converse, and messages survive a hard refresh', async ({ page }) => {
  await page.goto('/home', { waitUntil: 'networkidle' });
  await page.getByText('Start your first practice session').click();
  await page.getByText('The Skeptic', { exact: true }).click();
  await page.getByText('Book a meeting', { exact: true }).click();
  await page.getByText('Start session', { exact: true }).click();
  const box = page.getByPlaceholder('Type your reply…');
  await expect(box).toBeVisible({ timeout: 30_000 });
  sessionId = page.url().match(/session\/([0-9a-f-]{36})/)?.[1] ?? '';
  expect(sessionId).not.toBe('');

  await box.fill('Hi Dana — your team spends ~10 hours a week on manual dispatch. We cut that to 1.');
  await page.getByText('Send', { exact: true }).click();
  await expect(page.getByText(/why would I switch/).first()).toBeVisible({ timeout: 30_000 });
  await box.fill('It is $18 per seat and pays back in 3 weeks.');
  await page.getByText('Send', { exact: true }).click();
  await expect(page.getByText(/why would I switch/)).toHaveCount(2, { timeout: 30_000 });
  await evidence(page, 'OK-live-session');

  await page.reload({ waitUntil: 'networkidle' });
  await expect(page.getByText('pays back in 3 weeks').first()).toBeVisible({ timeout: 20_000 });
  expect(psql(`select count(*) from session_messages where session_id='${sessionId}'`)).toBe('4');
});

test('end session -> debrief with scores -> history -> progress (core value)', async ({ page }) => {
  test.skip(!sessionId, 'previous step failed');
  await page.goto(`/session/${sessionId}/live`, { waitUntil: 'networkidle' });
  await page.getByText('End', { exact: true }).first().click(); // window.confirm auto-accepted by fixture
  await expect(page.getByText('See your debrief')).toBeVisible({ timeout: 30_000 });
  await page.getByText('See your debrief').click();
  // Give the debrief + scoring workers a generous 60s.
  const debriefShown = await page.getByText('You named the buyer').first().waitFor({ timeout: 60_000 }).then(() => true, () => false);
  await evidence(page, debriefShown ? 'OK-debrief' : 'BUG-003-debrief-never-generated', true);
  const debriefRows = psql(`select count(*) from session_debriefs where session_id='${sessionId}'`);
  const scores = psql(`select count(*) from session_skill_scores where session_id='${sessionId}'`);
  const enqueueErrors = (readFileSync(BACKEND_LOG, 'utf8').match(/Custom Id cannot contain :/g) ?? []).length;
  test.info().annotations.push({ type: 'evidence', description: `session_status=${psql(`select status from practice_sessions where id='${sessionId}'`)}; debrief_rows=${debriefRows}; skill_score_rows=${scores}; 'Custom Id cannot contain :' errors in backend log=${enqueueErrors}; UI: ${(await bodyText(page)).slice(0, 160)}` });
  expect.soft(debriefShown, 'debrief content should appear after ending a session').toBe(true);
  expect.soft(debriefRows, 'session_debriefs row').toBe('1');
  expect.soft(scores, 'session_skill_scores rows').not.toBe('0');

  await page.goto('/history', { waitUntil: 'networkidle' });
  await expect.soft(page.getByText(/Skeptic|skeptic/).first()).toBeVisible({ timeout: 15_000 });
  await evidence(page, 'OK-history');

  await page.goto('/progress', { waitUntil: 'networkidle' });
  await page.waitForTimeout(2500);
  const text = await bodyText(page);
  await evidence(page, 'BUG-003-progress-after-session', true);
  test.info().annotations.push({ type: 'evidence', description: `progress: ${text.slice(0, 300)}` });
  expect.soft(text, 'progress should acknowledge the completed session').not.toMatch(/Complete your first session/i);
});
