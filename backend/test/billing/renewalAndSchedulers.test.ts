import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeSupabase, FakeCall, FakeResult } from '../helpers/fakeSupabase';

let fake = createFakeSupabase(() => ({ data: null }));
vi.mock('../../src/config/supabase', () => ({ supabaseAdmin: () => fake.client }));
vi.mock('../../src/config/env', () => ({ env: { frontendUrl: 'https://app.test', logLevel: 'silent', isProduction: false, nodeEnv: 'test' } }));
const enqueue = vi.fn();
vi.mock('../../src/jobs/queues', () => ({ enqueue: (...a: unknown[]) => enqueue(...a), getQueue: vi.fn() }));
vi.mock('../../src/lib/redisLock', () => ({
  withRedisLock: async (_k: string, fn: () => Promise<unknown>) => ({ acquired: true, value: await fn() }),
}));
const notify = vi.fn();
vi.mock('../../src/modules/notifications/notifications.service', () => ({ notify: (...a: unknown[]) => notify(...a) }));
vi.mock('../../src/modules/notifications/email.service', () => ({ buildPaymentFailedEmailHtml: () => '<p/>' }));
const verifyTransaction = vi.fn();
const chargeRenewal = vi.fn();
vi.mock('../../src/modules/billing/providers/flutterwave.provider', () => ({
  flutterwaveProvider: { verifyTransaction: (...a: unknown[]) => verifyTransaction(...a), chargeRenewal: (...a: unknown[]) => chargeRenewal(...a) },
}));

import { attemptRenewalChargeHandler, renewalTxRef } from '../../src/jobs/workers/attemptRenewalCharge.worker';
import { sweepStalledDunningHandler } from '../../src/jobs/workers/sweepStalledDunning.worker';
import { checkRenewalsDue, dispatchWeeklySummaries, isoWeek } from '../../src/jobs/scheduler';

const PERIOD_END = '2026-11-01T00:00:00.000Z';
const sub = (over = {}) => ({
  id: 's1', workspace_id: 'w1', plan_id: 'p1', status: 'active', canceled_at: null, current_period_end: PERIOD_END,
  dunning_started_at: null, plans: { price_amount: 29, currency: 'USD' }, ...over,
});
const use = (r: (c: FakeCall) => FakeResult | undefined) => {
  fake = createFakeSupabase((c) => r(c) ?? { data: null });
};
const base = (s = sub(), card: string | null = 'tok') => (c: FakeCall): FakeResult | undefined => {
  if (c.table === 'subscriptions' && c.op === 'select') return { data: s };
  if (c.table === 'workspaces') return { data: { owner_user_id: 'u1' } };
  if (c.table === 'users') return { data: { email: 'o@x.co' } };
  if (c.table === 'payment_transactions') return { data: card ? { card_token: card } : null };
  return undefined;
};
const job = (data: Record<string, unknown> = {}) => ({ data: { subscriptionId: 's1', ...data } }) as any;
const rpc = () => fake.calls.filter((c) => c.op === 'rpc' && c.table === 'reconcile_successful_payment');
const subUpdates = () => fake.calls.filter((c) => c.table === 'subscriptions' && c.op === 'update').map((c) => c.payload as any);
const REF = renewalTxRef('s1', PERIOD_END, 0);
const paid = { success: true, outcome: 'successful', amount: 29, currency: 'USD', providerTxId: '9' };

beforeEach(() => {
  vi.clearAllMocks();
  enqueue.mockResolvedValue('j');
  use(() => undefined);
});

describe('renewal charge (BL-05)', () => {
  it('uses a deterministic reference and records that SAME reference', async () => {
    expect(REF).toBe(renewalTxRef('s1', PERIOD_END, 0));
    expect(REF).not.toBe(renewalTxRef('s1', PERIOD_END, 1));
    use(base());
    verifyTransaction.mockResolvedValue({ success: false, outcome: 'not_found' });
    chargeRenewal.mockResolvedValue(paid);
    await attemptRenewalChargeHandler(job());
    expect(chargeRenewal).toHaveBeenCalledWith('tok', 29, 'USD', 'o@x.co', REF);
    expect(rpc()).toHaveLength(1);
    expect((rpc()[0].payload as any).p_provider_tx_ref).toBe(REF);
  });

  it('a scheduled downgrade is billed at the lower price and applied by the same RPC (BL-13)', async () => {
    use((c) => {
      if (c.table === 'plans') return { data: { price_amount: 18, currency: 'USD' } };
      return base(sub({ pending_plan_id: 'p0' }))(c);
    });
    verifyTransaction.mockResolvedValue({ success: false, outcome: 'not_found' });
    chargeRenewal.mockResolvedValue({ ...paid, amount: 18 });
    await attemptRenewalChargeHandler(job());
    expect(chargeRenewal).toHaveBeenCalledWith('tok', 18, 'USD', 'o@x.co', REF);
    expect((rpc()[0].payload as any).p_new_plan_id).toBe('p0');
  });

  it('crash after a successful charge: the retry finds it by reference and does NOT charge again', async () => {
    use(base());
    verifyTransaction.mockResolvedValue(paid);
    await attemptRenewalChargeHandler(job());
    expect(chargeRenewal).not.toHaveBeenCalled();
    expect(rpc()).toHaveLength(1);
  });

  it('a charge still pending at the provider is not repeated; the job retries', async () => {
    use(base());
    verifyTransaction.mockResolvedValue({ success: false, outcome: 'pending' });
    await expect(attemptRenewalChargeHandler(job())).rejects.toThrow(/pending/);
    expect(chargeRenewal).not.toHaveBeenCalled();
  });

  it('an unknown charge outcome throws (retry will verify by reference) and does not start dunning', async () => {
    use(base());
    verifyTransaction.mockResolvedValue({ success: false, outcome: 'not_found' });
    chargeRenewal.mockResolvedValue({ success: false, outcome: 'unknown' });
    await expect(attemptRenewalChargeHandler(job())).rejects.toThrow(/unknown/);
    expect(subUpdates()).toHaveLength(0);
    expect(notify).not.toHaveBeenCalled();
  });

  it('a declined charge records dunning state with past_due in ONE update, then enqueues the next attempt by key', async () => {
    use(base());
    verifyTransaction.mockResolvedValue({ success: false, outcome: 'not_found' });
    chargeRenewal.mockResolvedValue({ success: false, outcome: 'failed' });
    await attemptRenewalChargeHandler(job());
    expect(subUpdates()[0]).toMatchObject({ status: 'past_due', dunning_attempt: 1, next_dunning_at: expect.any(String) });
    expect(notify).toHaveBeenCalledOnce();
    expect(enqueue).toHaveBeenCalledWith('billing', 'attempt_renewal_charge', expect.objectContaining({ dunningAttempt: 1 }), expect.objectContaining({ idempotencyKey: expect.stringContaining('renewal-dunning:s1:') }));
  });

  it('the last dunning attempt failing cancels instead of retrying', async () => {
    use(base(sub({ status: 'past_due' })));
    verifyTransaction.mockResolvedValue({ success: false, outcome: 'failed' });
    await attemptRenewalChargeHandler(job({ dunningAttempt: 3, firstFailedAt: '2026-11-01T00:00:00Z' }));
    expect(subUpdates()[0]).toMatchObject({ status: 'canceled' });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('never charges a canceled subscription, or one already renewed', async () => {
    use(base(sub({ canceled_at: '2026-10-20' })));
    await attemptRenewalChargeHandler(job());
    expect(subUpdates()[0]).toMatchObject({ status: 'canceled' });
    use(base(sub({ current_period_end: new Date(Date.now() + 10 * 86400_000).toISOString() })));
    await attemptRenewalChargeHandler(job());
    expect(verifyTransaction).not.toHaveBeenCalled();
    expect(chargeRenewal).not.toHaveBeenCalled();
  });

  it('a renewal whose amount does not match the plan is not reconciled and raises an alert row', async () => {
    use(base());
    verifyTransaction.mockResolvedValue({ ...paid, amount: 1 });
    await expect(attemptRenewalChargeHandler(job())).rejects.toThrow(/mismatch/);
    expect(rpc()).toHaveLength(0);
    expect(fake.calls.some((c) => c.table === 'audit_log' && (c.payload as any).action === 'payment_amount_mismatch')).toBe(true);
  });
});

describe('stalled dunning sweeper (BL-05d)', () => {
  it('re-enqueues overdue attempts with the worker’s own key', async () => {
    use((c) =>
      c.table === 'subscriptions' && c.op === 'select'
        ? { data: [{ id: 's1', current_period_end: PERIOD_END, dunning_attempt: 1, dunning_started_at: '2026-11-02T00:00:00Z', next_dunning_at: '2026-11-03T00:00:00Z' }] }
        : undefined
    );
    await sweepStalledDunningHandler();
    expect(enqueue).toHaveBeenCalledWith('billing', 'attempt_renewal_charge', { subscriptionId: 's1', dunningAttempt: 1, firstFailedAt: '2026-11-02T00:00:00Z' },
      expect.objectContaining({ idempotencyKey: `renewal-dunning:s1:${Math.floor(new Date(PERIOD_END).getTime() / 1000)}:1` }));
  });
});

describe('schedulers (BL-14)', () => {
  const page = (n: number, start: number) => Array.from({ length: n }, (_, i) => ({ id: `id-${String(start + i).padStart(5, '0')}`, current_period_end: PERIOD_END }));

  it('checkRenewalsDue walks past the 1000-row cap', async () => {
    use((c) => {
      if (c.table === 'subscriptions' && c.op === 'select') {
        const canceled = c.filters.some((f) => f[0] === 'not' && f[1] === 'canceled_at');
        if (canceled) return { data: [] };
        return { data: c.filters.some((f) => f[0] === 'gt') ? page(120, 500) : page(500, 0) };
      }
      return undefined;
    });
    await checkRenewalsDue();
    expect(enqueue).toHaveBeenCalledTimes(620);
  });

  it('weekly summaries are paginated and keyed per user+workspace+ISO week', async () => {
    const members = (n: number, s: number) => Array.from({ length: n }, (_, i) => ({ id: `m-${String(s + i).padStart(5, '0')}`, user_id: `u${s + i}`, workspace_id: 'w1' }));
    use((c) =>
      c.table === 'workspace_members' && c.op === 'select' ? { data: c.filters.some((f) => f[0] === 'gt') ? members(30, 500) : members(500, 0) } : undefined
    );
    await dispatchWeeklySummaries();
    expect(enqueue).toHaveBeenCalledTimes(530);
    const key = enqueue.mock.calls[0][3].idempotencyKey as string;
    expect(key).toBe(`summary-u0-w1-${isoWeek(new Date())}`);
    await dispatchWeeklySummaries();
    expect(enqueue.mock.calls[530][3].idempotencyKey).toBe(key); // re-run => same keys => BullMQ drops duplicates
  });

  it('isoWeek', () => {
    expect(isoWeek(new Date('2026-12-05T10:00:00Z'))).toBe('2026-W49');
    expect(isoWeek(new Date('2027-01-01T00:00:00Z'))).toBe('2026-W53');
    expect(isoWeek(new Date('2026-01-01T00:00:00Z'))).toBe('2026-W01');
  });
});
