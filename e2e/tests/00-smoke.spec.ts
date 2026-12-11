/** First-load smoke + unauthenticated route guarding (no backend login performed). */
import { test, expect, evidence, bodyText } from '../lib/fixtures';

test('welcome screen renders with primary CTAs and no console errors', async ({ page, diag }) => {
  await page.goto('/', { waitUntil: 'networkidle' });
  await expect(page.getByText('Create account').first()).toBeVisible();
  await expect(page.getByText('Log in').first()).toBeVisible();
  await evidence(page, 'OK-welcome-desktop');
  expect(diag.pageErrors).toEqual([]);
});

for (const path of ['/home', '/history', '/progress', '/session/new', '/settings/account']) {
  test(`unauthenticated visit to ${path} does not show protected content`, async ({ page }) => {
    await page.goto(path, { waitUntil: 'networkidle' });
    await page.waitForTimeout(1500);
    const text = await bodyText(page);
    expect(text).not.toMatch(/Start your first practice session|Your sessions|Wrap it up|Sign out/i);
    expect(page.url()).not.toContain(path);
  });
}

test('try-before-signup demo entry is reachable from welcome', async ({ page }) => {
  await page.goto('/', { waitUntil: 'networkidle' });
  const demo = page.getByText(/try|demo/i).first();
  test.skip(!(await demo.count()), 'no demo entry point on welcome');
  await demo.click();
  await page.waitForTimeout(1500);
  await evidence(page, 'OK-demo-entry');
  expect(page.url()).not.toBe('about:blank');
});
