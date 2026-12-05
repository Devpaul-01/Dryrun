import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeSupabase, FakeCall, FakeResult } from '../helpers/fakeSupabase';

let fake = createFakeSupabase(() => ({ data: null }));
vi.mock('../../src/config/supabase', () => ({ supabaseAdmin: () => fake.client }));
vi.mock('../../src/config/env', () => ({ env: { frontendUrl: 'https://app.test', logLevel: 'silent', isProduction: false, nodeEnv: 'test' } }));
vi.mock('../../src/modules/analytics/analytics.service', () => ({ trackEvent: vi.fn() }));
const getLive = vi.fn();
vi.mock('../../src/modules/billing/subscriptions.repo', () => ({
  getLiveSubscription: (...a: unknown[]) => getLive(...a),
  getDisplaySubscription: vi.fn(),
}));
vi.mock('../../src/modules/billing/entitlements', () => ({ resolveEntitlementContext: vi.fn() }));
const verifyTransaction = vi.fn();
const chargeRenewal = vi.fn();
vi.mock('../../src/modules/billing/providers/flutterwave.provider', () => ({
  flutterwaveProvider: { name: 'flutterwave', verifyTransaction: (...a: unknown[]) => verifyTransaction(...a), chargeRenewal: (...a: unknown[]) => chargeRenewal(...a) },
}));

import { changePlan } from '../../src/modules/billing/billing.service';
import { ProviderUnavailableError } from '../../src/modules/billing/paymentProvider.interface';

const DAY = 86400_000;
const PRO = { id: 'pro', key: 'pro', price_amount: 18, currency: 'USD', is_active: true };
const SCALE = { id: 'scale', key: 'scale', price_amount: 48, currency: 'USD', is_active: true };
const sub = (over: Record<string, unknown> = {}) => ({
  id: 's1', status: 'active', plan_id: 'pro', pending_plan_id: null,
  current_period_start: new Date(Date.now() - 15 * DAY).toISOString(),
  current_period_end: new Date(Date.now() + 15 * DAY).toISOString(),
  ...over,
});
const use = (target: Record<string, unknown>, extra?: (c: FakeCall) => FakeResult | undefined) => {
  fake = createFakeSupabase((c) => {
    const e = extra?.(c);
    if (e) return e;
    if (c.table === 'plans') {
      const byKey = c.filters.find((f) => f[1] === 'key');
      if (byKey) return { data: target };
      return { data: c.filters.some((f) => f[2] === 'pro') ? PRO : target };
    }
    if (c.table === 'payment_transactions') return { data: { card_token: 'tok' } };
    if (c.table === 'workspaces') return { data: { owner_user_id: 'u1' } };
    if (c.table === 'users') return { data: { email: 'o@x.co' } };
    return { data: null };
  });
};
const calls = (table: string, op: string) => fake.calls.filter((c) => c.table === table && c.op === op);
const rpc = () => fake.calls.filter((c) => c.op === 'rpc' && c.table === 'reconcile_successful_payment');

beforeEach(() => {
  vi.clearAllMocks();
  getLive.mockResolvedValue(sub());
  verifyTransaction.mockResolvedValue({ success: false, outcome: 'not_found' });
  chargeRenewal.mockImplementation(async (_t: string, amount: number, currency: string) => ({
    success: true, outcome: 'successful', amount, currency, providerTxId: '9', cardToken: 'tok2',
  }));
});

describe('changePlan policy (BL-13)', () => {
  it('upgrade charges the prorated difference first and switches the plan in the same RPC', async () => {
    use(SCALE);
    const r = await changePlan('w1', 'scale', 'u1');
    expect(r).toMatchObject({ success: true, effective: 'immediate' });
    // (48-18) * ~half of the period ≈ 15
    expect((r as { charged_amount: number }).charged_amount).toBeGreaterThan(14.5);
    expect((r as { charged_amount: number }).charged_amount).toBeLessThan(15.5);
    expect(chargeRenewal).toHaveBeenCalledTimes(1);
    expect(rpc()).toHaveLength(1);
    expect(rpc()[0].payload).toMatchObject({ p_new_plan_id: 'scale', p_audit_action: 'plan_upgraded' });
    // no direct plan write outside the atomic RPC
    expect(calls('subscriptions', 'update')).toHaveLength(0);
  });

  it('does NOT switch plans when the card charge fails', async () => {
    use(SCALE);
    chargeRenewal.mockResolvedValue({ success: false, outcome: 'failed' });
    await expect(changePlan('w1', 'scale', 'u1')).rejects.toMatchObject({ status: 402 });
    expect(rpc()).toHaveLength(0);
    expect(calls('subscriptions', 'update')).toHaveLength(0);
  });

  it('does NOT switch when the outcome is unknown/pending, and does not double charge on retry', async () => {
    use(SCALE);
    chargeRenewal.mockResolvedValue({ success: false, outcome: 'unknown' });
    await expect(changePlan('w1', 'scale', 'u1')).rejects.toMatchObject({ status: 409 });
    expect(rpc()).toHaveLength(0);

    // retry: the provider already has the transaction for the deterministic reference
    chargeRenewal.mockClear();
    verifyTransaction.mockResolvedValue({ success: true, outcome: 'successful', amount: 15, currency: 'USD', providerTxId: '9' });
    await changePlan('w1', 'scale', 'u1');
    expect(chargeRenewal).not.toHaveBeenCalled();
    expect(rpc()).toHaveLength(1);
  });

  it('uses a deterministic reference per subscription, target plan and period', async () => {
    use(SCALE);
    await changePlan('w1', 'scale', 'u1');
    const ref1 = chargeRenewal.mock.calls[0][4];
    chargeRenewal.mockClear();
    await changePlan('w1', 'scale', 'u1');
    expect(chargeRenewal.mock.calls[0][4]).toBe(ref1);
  });

  it('reports a provider outage as 503 without changing anything', async () => {
    use(SCALE);
    verifyTransaction.mockRejectedValue(new ProviderUnavailableError('down'));
    await expect(changePlan('w1', 'scale', 'u1')).rejects.toMatchObject({ status: 503 });
    expect(rpc()).toHaveLength(0);
  });

  it('refuses an upgrade with no saved card', async () => {
    use(SCALE, (c) => (c.table === 'payment_transactions' ? { data: null } : undefined));
    await expect(changePlan('w1', 'scale', 'u1')).rejects.toMatchObject({ status: 400 });
    expect(chargeRenewal).not.toHaveBeenCalled();
  });

  it('downgrade is scheduled for the period end, with no charge and no immediate switch', async () => {
    getLive.mockResolvedValue(sub({ plan_id: 'scale' }));
    const LOW = { ...PRO };
    fake = createFakeSupabase((c) => {
      if (c.table === 'plans') {
        if (c.filters.some((f) => f[1] === 'key')) return { data: LOW };
        return { data: SCALE };
      }
      return { data: null };
    });
    const r = await changePlan('w1', 'pro', 'u1');
    expect(r).toMatchObject({ success: true, effective: 'period_end' });
    expect(chargeRenewal).not.toHaveBeenCalled();
    const upd = calls('subscriptions', 'update');
    expect(upd).toHaveLength(1);
    expect(upd[0].payload).toEqual({ pending_plan_id: 'pro' });
  });

  it('choosing the current plan clears a scheduled downgrade; otherwise it is rejected', async () => {
    use(PRO);
    getLive.mockResolvedValue(sub({ pending_plan_id: 'free' }));
    expect(await changePlan('w1', 'pro', 'u1')).toMatchObject({ effective: 'cleared' });
    expect(calls('subscriptions', 'update')[0].payload).toEqual({ pending_plan_id: null });
    getLive.mockResolvedValue(sub());
    await expect(changePlan('w1', 'pro', 'u1')).rejects.toMatchObject({ status: 400 });
  });

  it('requires an active subscription', async () => {
    use(SCALE);
    getLive.mockResolvedValue(null);
    await expect(changePlan('w1', 'scale', 'u1')).rejects.toMatchObject({ status: 400 });
  });
});
