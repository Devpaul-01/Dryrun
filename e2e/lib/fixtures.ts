import { test as base, expect, type Page, type BrowserContext } from 'playwright/test';
import { mkdirSync } from 'node:fs';
import { EVIDENCE_DIR } from './env';
import type { Session } from './stack';

type Diagnostics = { consoleErrors: string[]; failedRequests: string[]; pageErrors: string[] };

/**
 * `diag` collects console errors, uncaught page errors and failed/4xx/5xx API responses for every page
 * in the test's context and attaches them to the Playwright report, so each test leaves network/console evidence.
 */
export const test = base.extend<{ diag: Diagnostics }>({
  diag: [async ({ context }, use, testInfo) => {
    const d: Diagnostics = { consoleErrors: [], failedRequests: [], pageErrors: [] };
    const wire = (p: Page) => {
      p.on('console', (m) => { if (m.type() === 'error') d.consoleErrors.push(m.text().slice(0, 400)); });
      p.on('pageerror', (e) => d.pageErrors.push(String(e.message).slice(0, 400)));
      p.on('requestfailed', (r) => d.failedRequests.push(`FAILED ${r.method()} ${r.url()} ${r.failure()?.errorText}`));
      p.on('response', (r) => { if (r.url().includes(':3001') && r.status() >= 400) d.failedRequests.push(`HTTP ${r.status()} ${r.request().method()} ${r.url()}`); });
      // window.confirm (End session / Delete) — accept like a user who confirms
      p.on('dialog', (dl) => dl.accept().catch(() => {}));
    };
    context.pages().forEach(wire);
    context.on('page', wire);
    await use(d);
    await testInfo.attach('diagnostics.json', { body: JSON.stringify(d, null, 2), contentType: 'application/json' });
  }, { auto: true }],
});
export { expect };

/** Inject a session into the web client's storage (what the app writes after a successful login). */
export async function injectSession(context: BrowserContext, s: Session, workspaceId?: string) {
  await context.addInitScript(([a, r, e, w]) => {
    // Init scripts also run in opaque-origin frames where localStorage access throws; skip those.
    let ls: Storage; try { ls = window.localStorage; } catch { return; }
    if (!ls.getItem('dryrun.auth.accessToken')) {
      ls.setItem('dryrun.auth.accessToken', a as string);
      ls.setItem('dryrun.auth.refreshToken', r as string);
      ls.setItem('dryrun.auth.expiresAt', String(e));
      if (w) ls.setItem('dryrun.workspace.activeId', w as string);
    }
  }, [s.access_token, s.refresh_token, s.expires_at, workspaceId ?? null]);
}

/** Save a named evidence screenshot into audit-evidence/ (in addition to Playwright's own artifacts). */
export async function evidence(page: Page, name: string, fullPage = false) {
  mkdirSync(EVIDENCE_DIR, { recursive: true });
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${EVIDENCE_DIR}${name}.png`, fullPage });
}

export async function bodyText(page: Page) {
  return (await page.innerText('body')).replace(/\s+/g, ' ');
}
