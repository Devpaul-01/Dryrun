/** Layout checks at phone / small-phone / tablet / desktop sizes: horizontal overflow, clipped CTAs, tap targets. */
import { test, expect, evidence, injectSession } from '../lib/fixtures';
import { createSession, instantSetup, provisionIsolatedUsers, type TestUser } from '../lib/stack';

const viewports = [
  { name: 'iphone-se', width: 320, height: 568, isMobile: true, hasTouch: true },
  { name: 'pixel-7', width: 412, height: 915, isMobile: true, hasTouch: true },
  { name: 'ipad', width: 820, height: 1180, isMobile: true, hasTouch: true },
  { name: 'desktop', width: 1440, height: 900, isMobile: false, hasTouch: false },
];

let U: TestUser; let sid = '';
test.beforeAll(async () => {
  [U] = await provisionIsolatedUsers(['resp']);
  await instantSetup(U);
  sid = (await createSession(U)).body.session.id;
});

async function overflow(page) {
  return page.evaluate(() => {
    const vw = document.documentElement.clientWidth;
    const offenders = [...document.querySelectorAll('body *')]
      .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && (r.right > vw + 1 || r.left < -1) && getComputedStyle(el).position !== 'fixed'; })
      .slice(0, 5).map((el) => `${el.tagName}:${(el.textContent || '').trim().slice(0, 40)}`);
    return { scrollW: document.documentElement.scrollWidth, vw, offenders };
  });
}

async function smallTapTargets(page) {
  return page.evaluate(() => [...document.querySelectorAll('[role="button"],button,a,input,textarea')]
    .map((el) => ({ el, r: el.getBoundingClientRect() }))
    .filter(({ r }) => r.width > 0 && r.height > 0 && (r.height < 32 || r.width < 32))
    .map(({ el, r }) => `${(el.textContent || el.getAttribute('placeholder') || el.tagName).trim().slice(0, 30)} ${Math.round(r.width)}x${Math.round(r.height)}`));
}

for (const vp of viewports) {
  test.describe(vp.name, () => {
    test.use({ viewport: { width: vp.width, height: vp.height }, isMobile: vp.isMobile, hasTouch: vp.hasTouch });

    test('public screens: no horizontal overflow, CTAs visible', async ({ page }) => {
      for (const path of ['/', '/signup', '/login']) {
        await page.goto(path, { waitUntil: 'networkidle' });
        const o = await overflow(page);
        await evidence(page, `RESP-${vp.name}-${path === '/' ? 'welcome' : path.slice(1)}`);
        expect.soft(o.scrollW, `${path} overflow: ${o.offenders.join(' | ')}`).toBeLessThanOrEqual(o.vw + 1);
      }
      await page.goto('/signup', { waitUntil: 'networkidle' });
      await expect(page.getByText('Create account', { exact: true }).last()).toBeInViewport();
    });

    test('authenticated screens: home, new session, live session, settings', async ({ page, context }) => {
      await injectSession(context, U.session);
      const report: string[] = [];
      for (const [label, path] of [['home', '/home'], ['session-new', '/session/new'], ['live', `/session/${sid}/live`], ['settings', '/settings/account'], ['history', '/history']]) {
        await page.goto(path, { waitUntil: 'networkidle' });
        await page.waitForTimeout(1500);
        const o = await overflow(page);
        await evidence(page, `RESP-${vp.name}-${label}`);
        report.push(`${label}: scrollW=${o.scrollW}/vw=${o.vw} ${o.offenders.join(' | ')}`);
        expect.soft(o.scrollW, `${label} overflow ${o.offenders.join(' | ')}`).toBeLessThanOrEqual(o.vw + 1);
        if (label === 'live') {
          const box = page.getByPlaceholder('Type your reply…');
          await expect.soft(box).toBeInViewport();
          await expect.soft(page.getByText('Send', { exact: true })).toBeInViewport();
          if (vp.isMobile) report.push(`small tap targets on live: ${(await smallTapTargets(page)).join('; ')}`);
        }
      }
      test.info().annotations.push({ type: 'layout', description: report.join('\n') });
    });
  });
}
