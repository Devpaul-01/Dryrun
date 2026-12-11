/**
 * "As shipped" behaviour: real UI logins through the backend (POST /auth/login), exactly as a user would.
 * Demonstrates BUG-002 (shared service-role client adopts the last logged-in user's session, and the
 * recursive workspace_members RLS policy then fails every workspace-scoped query).
 * Runs LAST because it leaves the backend in the broken state.
 */
import { test, expect, evidence, bodyText } from '../lib/fixtures';
import { API, PASSWORD } from '../lib/env';
import { api, backendLogin, restartBackend, signupAndVerify, uniqueEmail } from '../lib/stack';

let alice = '', bob = '';

test.beforeAll(async () => {
  alice = uniqueEmail('shipped-alice'); bob = uniqueEmail('shipped-bob');
  restartBackend();
  await signupAndVerify(alice, 'Alice'); // NOTE: verify-email alone already calls verifyOtp on the shared client,
  restartBackend();                      // so without this restart Bob's signup below fails (BUG-002 itself)
  await signupAndVerify(bob, 'Bob');
  restartBackend(); // start this scenario from a clean process
});

async function uiLogin(page, email: string) {
  await page.goto('/login', { waitUntil: 'networkidle' });
  await page.locator('input').nth(0).fill(email);
  await page.locator('input').nth(1).fill(PASSWORD);
  await page.getByText('Log in', { exact: true }).last().click();
  await page.waitForTimeout(4000);
}

test('a brand-new user who logs in through the UI can reach onboarding', async ({ page, diag }) => {
  await uiLogin(page, alice);
  const text = await bodyText(page);
  await evidence(page, 'BUG-002-first-login-cannot-reach-dryrun');
  test.info().annotations.push({ type: 'evidence', description: `ui=${text.slice(0, 250)} | api=${diag.failedRequests.join(' ; ')}` });
  expect(text).not.toMatch(/Couldn.t reach DryRun/i);
  expect(diag.failedRequests.filter((r) => r.includes('HTTP 403'))).toEqual([]);
});

test('two users logged in at once: each keeps working after the other logs in', async ({ browser }) => {
  restartBackend();
  const ctxA = await browser.newContext(); const ctxB = await browser.newContext();
  const pa = await ctxA.newPage(); const pb = await ctxB.newPage();
  await uiLogin(pa, alice);
  const aliceTok = await pa.evaluate(() => localStorage.getItem('dryrun.auth.accessToken'));
  const aliceWs = await pa.evaluate(() => localStorage.getItem('dryrun.workspace.activeId'));
  const before = await api(aliceTok, 'GET', '/onboarding/status', undefined, aliceWs ? { 'x-workspace-id': aliceWs } : {});
  await uiLogin(pb, bob);
  const after = await api(aliceTok, 'GET', '/onboarding/status', undefined, aliceWs ? { 'x-workspace-id': aliceWs } : {});
  await pa.reload({ waitUntil: 'networkidle' }); await pa.waitForTimeout(3000);
  await evidence(pa, 'BUG-002-alice-after-bob-logs-in');
  await evidence(pb, 'BUG-002-bob-after-login');
  test.info().annotations.push({ type: 'evidence', description: `alice /onboarding/status before bob login=${before.status}, after=${after.status} ${JSON.stringify(after.body).slice(0, 200)}` });
  expect(after.status).toBe(200);
  await ctxA.close(); await ctxB.close();
});

test('signup keeps working after someone else has logged in', async ({ page }) => {
  restartBackend();
  const login = await backendLogin(alice);
  expect(login.status).toBe(200);
  const res = await fetch(`${API}/auth/signup`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: uniqueEmail('shipped-carol'), password: PASSWORD, displayName: 'Carol' }) });
  const body = await res.text();
  test.info().annotations.push({ type: 'evidence', description: `signup after a login -> ${res.status} ${body.slice(0, 200)}` });

  await page.goto('/signup', { waitUntil: 'networkidle' });
  await page.locator('input').nth(0).fill('Dave'); await page.locator('input').nth(1).fill(uniqueEmail('shipped-dave')); await page.locator('input').nth(2).fill(PASSWORD);
  await page.getByText('Create account', { exact: true }).last().click();
  await page.waitForTimeout(3000);
  await evidence(page, 'BUG-002-signup-fails-after-any-login');
  expect(res.status).toBe(201);
});

test.afterAll(() => restartBackend());
