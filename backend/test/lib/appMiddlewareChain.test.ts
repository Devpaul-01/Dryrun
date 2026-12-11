import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AddressInfo } from 'net';
import type { Server } from 'http';

/**
 * AW-02: the authenticate / resolveWorkspace / rate-limit chain must run exactly once per request,
 * regardless of which router serves it (it used to run once per preceding /api/v1 mount).
 */
const counts = vi.hoisted(() => ({ authenticate: 0, resolveWorkspace: 0, defaultRateLimit: 0 }));

vi.mock('../../src/config/env', () => ({
  env: { logLevel: 'silent', isProduction: false, nodeEnv: 'test', frontendUrl: 'http://localhost:3000', sentry: {}, defaults: {} },
}));
vi.mock('../../src/middleware/authenticate', () => ({ authenticate: (_q: any, _s: any, n: any) => (counts.authenticate++, n()) }));
vi.mock('../../src/middleware/resolveWorkspace', () => ({ resolveWorkspace: (_q: any, _s: any, n: any) => (counts.resolveWorkspace++, n()) }));
vi.mock('../../src/middleware/rateLimit', () => ({ defaultRateLimit: (_q: any, _s: any, n: any) => (counts.defaultRateLimit++, n()) }));
vi.mock('../../src/middleware/requireAdmin', () => ({ requireAdmin: (_q: any, _s: any, n: any) => n() }));
vi.mock('../../src/middleware/requestLogging', () => ({ requestLogging: (_q: any, _s: any, n: any) => n() }));
vi.mock('../../src/middleware/requestId', () => ({ requestId: (_q: any, _s: any, n: any) => n() }));
vi.mock('../../src/middleware/securityHeaders', () => ({ securityHeaders: (_q: any, _s: any, n: any) => n() }));

const stub = vi.hoisted(() => async (ping: string) => {
  const { Router } = await import('express');
  const r = Router();
  r.get(ping, (_req, res) => res.json({ ok: true }));
  return r;
});
const routers: Array<[string, string, string?]> = [
  ['auth/auth.routes', '/__auth'], ['auth/emailHook.routes', '/__hook'], ['auth/profile.routes', '/me'],
  ['auth/notificationPreferences.routes', '/notification-preferences'], ['auth/export.routes', '/export'],
  ['workspace/workspace.routes', '/__ws'], ['practice/onboarding.routes', '/__onb'], ['practice/dashboard.routes', '/__dash'],
  ['practice/session.routes', '/__sess'], ['practice/persona.routes', '/personas'], ['coaching/badges.routes', '/badges'],
  ['coaching/skillTrend.routes', '/skill-trend'], ['coaching/curriculum.routes', '/curriculum/current'],
  ['billing/billing.routes', '/__bill'], ['billing/webhook.routes', '/__wh'], ['files/upload.routes', '/__up'],
  ['notifications/notifications.routes', '/__notif'], ['analytics/analytics.routes', '/__an'], ['demo/demo.routes', '/__demo'],
  ['admin/admin.routes', '/__admin'], ['health/health.routes', '/__health'], ['auth/webLinks.routes', '/__web'],
];
for (const [path, ping] of routers) {
  vi.doMock(`../../src/modules/${path}`, async () => ({ default: await stub(ping) }));
}
vi.doMock('../../src/modules/coaching/playbook.routes', async () => ({
  default: await stub('/playbooks'),
  publicPlaybookRouter: await stub('/__public'),
}));

let server: Server;
let base: string;
beforeAll(async () => {
  const { default: app } = await import('../../src/app');
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

const hit = async (path: string) => {
  counts.authenticate = counts.resolveWorkspace = counts.defaultRateLimit = 0;
  const res = await fetch(base + path);
  return { status: res.status, ...counts };
};

describe('authed middleware chain (AW-02)', () => {
  it.each(['/api/v1/curriculum/current', '/api/v1/playbooks', '/api/v1/badges', '/api/v1/personas', '/api/v1/skill-trend'])(
    'runs once for %s (previously five times)', async (path) => {
      expect(await hit(path)).toMatchObject({ status: 200, authenticate: 1, resolveWorkspace: 1, defaultRateLimit: 1 });
    }
  );

  it.each(['/api/v1/billing/__bill', '/api/v1/uploads/__up', '/api/v1/notifications/__notif', '/api/v1/analytics/__an', '/api/v1/sessions/__sess'])(
    'runs once for %s (previously six times)', async (path) => {
      expect(await hit(path)).toMatchObject({ status: 200, authenticate: 1, resolveWorkspace: 1, defaultRateLimit: 1 });
    }
  );

  it('user routes authenticate once and skip workspace resolution; unknown paths 404', async () => {
    expect(await hit('/api/v1/user/me')).toMatchObject({ status: 200, authenticate: 1, resolveWorkspace: 0 });
    expect((await hit('/api/v1/nope')).status).toBe(404);
  });

  it('webhooks and public routes are not authenticated', async () => {
    expect(await hit('/api/v1/billing/webhooks/__wh')).toMatchObject({ status: 200, authenticate: 0 });
    expect(await hit('/api/v1/public/__public')).toMatchObject({ status: 200, authenticate: 0 });
  });
});

describe('client errors are 4xx, not 500', () => {
  it('rejects a disallowed browser origin with 403 and no CORS headers', async () => {
    const res = await fetch(base + '/api/v1/personas', { headers: { Origin: 'https://evil.example' } });
    expect(res.status).toBe(403);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
    const ok = await fetch(base + '/api/v1/personas', { headers: { Origin: 'http://localhost:3000' } });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('access-control-allow-origin')).toBe('http://localhost:3000');
  });

  it('answers malformed JSON with 400 INVALID_JSON', async () => {
    const res = await fetch(base + '/api/v1/personas', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"email":' });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'INVALID_JSON' });
  });

  it('answers a body over the 1mb limit with 413', async () => {
    const res = await fetch(base + '/api/v1/personas', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ blob: 'x'.repeat(2 * 1024 * 1024) }),
    });
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ error: 'PAYLOAD_TOO_LARGE' });
  });
});
