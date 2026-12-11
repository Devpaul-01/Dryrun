/**
 * Failure injection in the live session UI: bad AI output, AI outages, slow AI, offline, backend errors,
 * backend restart, invalid session tokens. The AI faults are injected at the local LLM stand-in.
 */
import { test, expect, evidence, bodyText, injectSession } from '../lib/fixtures';
import { createSession, instantSetup, llmMode, provisionIsolatedUsers, psql, restartBackend, type TestUser } from '../lib/stack';
import { execFileSync } from 'node:child_process';

let U: TestUser;

test.beforeAll(async () => { [U] = await provisionIsolatedUsers(['resil']); await instantSetup(U); });
test.beforeEach(async ({ context }) => { await injectSession(context, U.session); });
test.afterEach(async () => { await llmMode('normal'); });

async function openLive(page) {
  const sid = (await createSession(U)).body.session.id as string;
  await page.goto(`/session/${sid}/live`, { waitUntil: 'networkidle' });
  const box = page.getByPlaceholder('Type your reply…');
  await expect(box).toBeVisible({ timeout: 20_000 });
  return { sid, box };
}
async function send(page, box, text: string) {
  await box.fill(text);
  await page.getByText('Send', { exact: true }).click();
}

test('malformed AI JSON on one call: user sees a clear error or a recovered reply, never raw JSON', async ({ page }) => {
  const { sid, box } = await openLive(page);
  await llmMode('malformed', { remaining: 1 });
  await send(page, box, 'Testing a malformed model response');
  await page.waitForTimeout(6000);
  const text = await bodyText(page);
  await evidence(page, 'RES-ai-malformed-once');
  expect(text).not.toContain('{"reply"');
  test.info().annotations.push({ type: 'evidence', description: `rows=${psql(`select string_agg(role::text, ',' order by sequence_index) from session_messages where session_id='${sid}'`)} ui=${text.slice(-300)}` });
});

test('AI outage (all models 500): error is shown, the typed message is not silently lost, retry works after recovery', async ({ page }) => {
  const { sid, box } = await openLive(page);
  await llmMode('http500', { remaining: 50 });
  await send(page, box, 'Message sent during an AI outage');
  await page.waitForTimeout(8000);
  const during = await bodyText(page);
  await evidence(page, 'RES-ai-outage');
  const persisted = psql(`select count(*) from session_messages where session_id='${sid}' and content='Message sent during an AI outage'`);
  const visible = during.includes('Message sent during an AI outage') || (await box.inputValue()).includes('AI outage');
  test.info().annotations.push({ type: 'evidence', description: `persisted_user_rows=${persisted} visible_or_restored=${visible} ui_tail=${during.slice(-300)}` });
  expect(during).toMatch(/try again|couldn.t|something went wrong|unavailable|failed|retry/i);
  expect(visible, 'user text should remain visible or be restored to the composer').toBe(true);

  await llmMode('normal');
  const retry = page.getByText(/retry|try again/i).first();
  if (await retry.count()) await retry.click(); else await send(page, box, 'Message after recovery');
  await expect(page.getByText(/why would I switch/).first()).toBeVisible({ timeout: 30_000 });
});

test('slow AI (beyond the 15s gateway timeout) shows progress and then a recoverable error', async ({ page }) => {
  const { box } = await openLive(page);
  await llmMode('slow', { remaining: 10, delayMs: 40_000 });
  const t0 = Date.now();
  await send(page, box, 'Testing a very slow model');
  await page.waitForTimeout(3000);
  await evidence(page, 'RES-ai-slow-in-progress');
  const sendDisabled = await page.getByText('Send', { exact: true }).isDisabled().catch(() => null);
  await page.waitForFunction(() => /try again|couldn.t|timed out|went wrong|failed|retry|why would I switch/i.test(document.body.innerText), null, { timeout: 75_000 });
  test.info().annotations.push({ type: 'evidence', description: `resolved after ${Math.round((Date.now() - t0) / 1000)}s; send disabled while pending=${sendDisabled}` });
  await evidence(page, 'RES-ai-slow-resolved');
});

test('going offline mid-session: error surfaced, no phantom success, works again when back online', async ({ page, context }) => {
  const { sid, box } = await openLive(page);
  await context.setOffline(true);
  await send(page, box, 'Sent while offline');
  await page.waitForTimeout(4000);
  const text = await bodyText(page);
  await evidence(page, 'RES-offline-send');
  expect(text).toMatch(/offline|connection|network|couldn.t|try again|failed/i);
  expect(psql(`select count(*) from session_messages where session_id='${sid}' and content='Sent while offline'`)).toBe('0');
  await context.setOffline(false);
  await page.waitForTimeout(1500);
  // The UI marks the bubble "Failed to send — tap to retry" and holds the composer until it is retried.
  const composerEditable = await box.isEditable();
  test.info().annotations.push({ type: 'evidence', description: `composer editable while a failed message is pending: ${composerEditable}` });
  await page.getByText(/tap to retry/i).first().click();
  await expect(page.getByText(/why would I switch/).first()).toBeVisible({ timeout: 30_000 });
  expect(psql(`select count(*) from session_messages where session_id='${sid}' and content='Sent while offline'`)).toBe('1');
  await evidence(page, 'RES-offline-retried');
});

test('dashboard API 500: home shows an error/retry state instead of a blank or misleading screen', async ({ page }) => {
  await page.route('**/api/v1/dashboard**', (r) => r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":{"code":"INTERNAL","message":"boom"}}' }));
  await page.goto('/home', { waitUntil: 'networkidle' });
  await page.waitForTimeout(2500);
  const text = await bodyText(page);
  await evidence(page, 'RES-dashboard-500');
  expect(text).toMatch(/try again|retry|went wrong|couldn.t/i);
});

test('backend restart during a session: next send recovers without a stuck UI', async ({ page }) => {
  const { box } = await openLive(page);
  try { execFileSync('pkill', ['-f', 'dist/src/start-all.js']); } catch { /* already stopped */ }
  await page.waitForTimeout(1000);
  await send(page, box, 'Sent while backend is down');
  await page.waitForTimeout(4000);
  await evidence(page, 'RES-backend-down');
  const down = await bodyText(page);
  restartBackend();
  await page.waitForTimeout(1000);
  // Same contract as offline: the failed bubble offers "tap to retry" and the composer waits for it.
  if (await page.getByText(/tap to retry/i).count()) await page.getByText(/tap to retry/i).first().click();
  else await send(page, box, 'Sent after backend restart');
  await expect(page.getByText(/why would I switch/).first()).toBeVisible({ timeout: 30_000 });
  test.info().annotations.push({ type: 'evidence', description: `while down: ${down.slice(-250)}` });
});

test('invalid / revoked stored token sends the user back to login', async ({ browser }) => {
  const ctx = await browser.newContext();
  await ctx.addInitScript(() => {
    localStorage.setItem('dryrun.auth.accessToken', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.invalid');
    localStorage.setItem('dryrun.auth.refreshToken', 'revoked-refresh-token');
  });
  const page = await ctx.newPage();
  await page.goto('/home', { waitUntil: 'networkidle' });
  await page.waitForTimeout(4000);
  await evidence(page, 'RES-invalid-token');
  const text = await bodyText(page);
  test.info().annotations.push({ type: 'evidence', description: `url=${page.url()} text=${text.slice(0, 200)}` });
  expect(text).toMatch(/Log in|Create account|Welcome/i);
  await ctx.close();
});
