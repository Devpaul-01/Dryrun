import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeSupabase, FakeCall, FakeResult } from '../helpers/fakeSupabase';

let fake = createFakeSupabase(() => ({ data: null }));
vi.mock('../../src/config/supabase', () => ({ supabaseAdmin: () => fake.client }));
vi.mock('../../src/config/env', () => ({ env: { logLevel: 'silent', isProduction: false, nodeEnv: 'test', defaults: {} } }));
const trackEvent = vi.fn();
vi.mock('../../src/modules/analytics/analytics.service', () => ({ trackEvent: (...a: unknown[]) => trackEvent(...a) }));
vi.mock('../../src/config/cache', () => ({
  cached: async (_k: string, _o: unknown, fn: () => Promise<unknown>) => fn(),
  cacheKeys: { planById: (i: string) => `p:${i}`, planByKey: (k: string) => `k:${k}` },
  CACHE_TTL: { STABLE_MINUTES_30: 1800 },
}));
const enforcement = vi.fn();
vi.mock('../../src/config/systemConfig', () => ({ isPaymentEnforcementEnabled: () => enforcement() }));
const getLive = vi.fn();
vi.mock('../../src/modules/billing/subscriptions.repo', () => ({ getLiveSubscription: (...a: unknown[]) => getLive(...a) }));

import { canStartSession, getSessionQuota, usageWindowStart, utcMonthStart } from '../../src/modules/billing/entitlements';

const FREE = { id: 'pf', key: 'free', session_limit_per_month: 4 };
const PRO = { id: 'pp', key: 'pro', session_limit_per_month: null };
const use = (r: (c: FakeCall) => FakeResult | undefined) => {
  fake = createFakeSupabase((c) => r(c) ?? { data: null });
};
const plans = (c: FakeCall): FakeResult | undefined => {
  if (c.table === 'plans') return { data: c.filters.some((f) => f[2] === 'free') ? FREE : PRO };
  return undefined;
};
const ws = { id: 'w1' } as never;

beforeEach(() => {
  vi.clearAllMocks();
  enforcement.mockResolvedValue(true);
  getLive.mockResolvedValue(null);
  use(plans);
});

describe('usageWindowStart (BL-11)', () => {
  const now = new Date('2026-12-15T10:00:00Z');
  it('uses the UTC calendar month with no paid subscription', () => {
    expect(usageWindowStart(null, now).toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(utcMonthStart(new Date('2026-12-31T23:59:59Z')).toISOString()).toBe('2026-12-01T00:00:00.000Z');
  });
  it('follows the billing period while it is current', () => {
    const w = usageWindowStart({ current_period_start: '2026-12-10T00:00:00Z', current_period_end: '2027-01-10T00:00:00Z' }, now);
    expect(w.toISOString()).toBe('2026-12-10T00:00:00.000Z');
  });
  it('starts a new window at the period end once the period has lapsed', () => {
    const w = usageWindowStart({ current_period_start: '2026-11-01T00:00:00Z', current_period_end: '2026-12-01T00:00:00Z' }, now);
    expect(w.toISOString()).toBe('2026-12-01T00:00:00.000Z');
  });
});

describe('getSessionQuota / canStartSession (BL-11, BL-12)', () => {
  it('returns the plan limit and window when enforcement is on', async () => {
    const q = await getSessionQuota('w1');
    expect(q).toMatchObject({ limit: 4, planKey: 'free' });
  });
  it('is unlimited when enforcement is off or the plan has no limit', async () => {
    enforcement.mockResolvedValue(false);
    expect((await getSessionQuota('w1')).limit).toBeNull();
    enforcement.mockResolvedValue(true);
    getLive.mockResolvedValue({ status: 'active', plan_id: 'pp', current_period_start: '2026-12-01T00:00:00Z', current_period_end: '2027-01-01T00:00:00Z' });
    expect((await getSessionQuota('w1')).limit).toBeNull();
  });
  it('fails OPEN (and says so) when the enforcement flag cannot be read', async () => {
    enforcement.mockRejectedValue(new Error('db and cache down'));
    expect((await getSessionQuota('w1')).limit).toBeNull();
    await expect(canStartSession(ws)).resolves.toEqual({ allowed: true });
  });
  it('counts only active/completed sessions inside the window', async () => {
    use((c) => {
      const p = plans(c);
      if (p) return p;
      if (c.table === 'practice_sessions') return { data: null, count: 4 };
      return undefined;
    });
    const r = await canStartSession(ws);
    expect(r.allowed).toBe(false);
    const q = fake.calls.find((c) => c.table === 'practice_sessions')!;
    expect(q.filters.some((f) => f[0] === 'in' && JSON.stringify(f[2]) === JSON.stringify(['active', 'completed']))).toBe(true);
    expect(q.filters.some((f) => f[0] === 'gte' && f[1] === 'created_at')).toBe(true);
  });
  it('does not wait for analytics inserts on the allow path', async () => {
    enforcement.mockResolvedValue(false);
    trackEvent.mockReturnValue(new Promise(() => undefined)); // never resolves
    await expect(canStartSession(ws)).resolves.toEqual({ allowed: true });
  });
});
