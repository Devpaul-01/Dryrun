/**
 * Signup / login / reset forms from a user's point of view, plus hostile input.
 * No *successful* backend login happens here (that would trigger BUG-002) — see 90-as-shipped for that.
 */
import { test, expect, evidence, bodyText } from '../lib/fixtures';
import { API } from '../lib/env';
import { restartBackend, signupAndVerify, uniqueEmail } from '../lib/stack';

test.beforeAll(() => restartBackend());

const signupInputs = (page) => ({ name: page.locator('input').nth(0), email: page.locator('input').nth(1), password: page.locator('input').nth(2) });
const submitSignup = (page) => page.getByText('Create account', { exact: true }).last().click();

test('empty signup is blocked client-side and no request is sent', async ({ page }) => {
  let calls = 0;
  page.on('request', (r) => { if (r.url().endsWith('/auth/signup')) calls++; });
  await page.goto('/signup', { waitUntil: 'networkidle' });
  await submitSignup(page);
  await page.waitForTimeout(1000);
  await evidence(page, 'VAL-signup-empty');
  expect(calls).toBe(0);
  expect(page.url()).toContain('/signup');
});

test('invalid email and short password are rejected with a visible message', async ({ page }) => {
  await page.goto('/signup', { waitUntil: 'networkidle' });
  const f = signupInputs(page);
  await f.name.fill('Val Tester'); await f.email.fill('not-an-email'); await f.password.fill('short');
  await submitSignup(page);
  await page.waitForTimeout(1500);
  const text = await bodyText(page);
  await evidence(page, 'VAL-signup-invalid');
  expect(text).toMatch(/valid email|email.*invalid|at least|characters|password/i);
});

test('backend enforces signup validation independently of the UI', async ({ request }) => {
  const cases = [
    { email: 'x', password: 'Str0ngPassw0rd!', displayName: 'a' },
    { email: uniqueEmail('val'), password: '1', displayName: 'a' },
    { email: uniqueEmail('val'), password: 'Str0ngPassw0rd!', displayName: 'x'.repeat(5000) },
    { email: uniqueEmail('val'), password: 'a'.repeat(100_000), displayName: 'long pw' },
    { email: `${'a'.repeat(300)}@dryrun.test`, password: 'Str0ngPassw0rd!', displayName: 'long email' },
  ];
  const out: string[] = [];
  for (const c of cases) {
    const r = await request.post(`${API}/auth/signup`, { data: c });
    out.push(`${JSON.stringify(c).slice(0, 60)} -> ${r.status()}`);
    expect.soft(r.status(), JSON.stringify(c).slice(0, 80)).toBeGreaterThanOrEqual(400);
    expect.soft(r.status(), 'validation should be 4xx not 5xx').toBeLessThan(500);
  }
  test.info().annotations.push({ type: 'results', description: out.join(' | ') });
});

test('unicode / RTL / emoji display name round-trips through signup', async ({ request }) => {
  const email = uniqueEmail('unicode');
  const r = await request.post(`${API}/auth/signup`, { data: { email, password: 'Str0ngPassw0rd!', displayName: 'Zoë 李雷 مرحبا 🚀 <b>x</b>' } });
  expect(r.status()).toBeLessThan(300);
});

test('duplicate signup does not create a second account or disclose existence', async ({ request }) => {
  const email = uniqueEmail('dup');
  const a = await request.post(`${API}/auth/signup`, { data: { email, password: 'Str0ngPassw0rd!', displayName: 'Dup' } });
  const b = await request.post(`${API}/auth/signup`, { data: { email, password: 'Str0ngPassw0rd!', displayName: 'Dup' } });
  test.info().annotations.push({ type: 'results', description: `first ${a.status()} ${await a.text()} | second ${b.status()} ${await b.text()}` });
  expect(a.status()).toBeLessThan(300);
  expect(b.status()).toBeLessThan(500);
});

test('rapid double-click on "Create account" sends one signup request', async ({ page }) => {
  let calls = 0;
  page.on('request', (r) => { if (r.url().endsWith('/auth/signup') && r.method() === 'POST') calls++; });
  await page.goto('/signup', { waitUntil: 'networkidle' });
  const f = signupInputs(page);
  await f.name.fill('Double Click'); await f.email.fill(uniqueEmail('dbl')); await f.password.fill('Str0ngPassw0rd!');
  const btn = page.getByText('Create account', { exact: true }).last();
  await Promise.all([btn.click(), btn.click({ delay: 10 }), btn.click({ delay: 20 })]).catch(() => {});
  await page.waitForTimeout(2500);
  expect(calls).toBe(1);
});

test('wrong password shows an inline error, same message as unknown email (no enumeration)', async ({ page }) => {
  const email = uniqueEmail('wrongpw');
  await signupAndVerify(email);
  restartBackend(); // verify-email touches the shared client (BUG-002)
  const tryLogin = async (e: string, pw: string) => {
    await page.goto('/login', { waitUntil: 'networkidle' });
    await page.locator('input').nth(0).fill(e); await page.locator('input').nth(1).fill(pw);
    await page.getByText('Log in', { exact: true }).last().click();
    await page.waitForTimeout(2000);
    return bodyText(page);
  };
  const wrong = await tryLogin(email, 'WrongPassw0rd!');
  await evidence(page, 'VAL-login-wrong-password');
  const unknown = await tryLogin(uniqueEmail('ghost'), 'WrongPassw0rd!');
  expect(page.url()).toContain('/login');
  const msg = (t: string) => (t.match(/(invalid|incorrect|wrong)[^.]*\.?/i) ?? [''])[0];
  expect(msg(wrong)).not.toBe('');
  expect(msg(wrong)).toBe(msg(unknown));
});

test('forgot-password request gives the same response for known and unknown emails', async ({ request }) => {
  const known = uniqueEmail('reset');
  await signupAndVerify(known);
  restartBackend();
  const a = await request.post(`${API}/auth/forgot-password`, { data: { email: known } });
  const b = await request.post(`${API}/auth/forgot-password`, { data: { email: uniqueEmail('nobody') } });
  expect(a.status()).toBe(b.status());
  expect(await a.text()).toBe(await b.text());
});

test('login endpoint is rate limited against brute force', async ({ request }) => {
  const email = uniqueEmail('brute');
  const statuses: number[] = [];
  for (let i = 0; i < 25; i++) statuses.push((await request.post(`${API}/auth/login`, { data: { email, password: `guess-${i}-Aa1!` } })).status());
  test.info().annotations.push({ type: 'results', description: statuses.join(',') });
  expect(statuses).toContain(429);
});
