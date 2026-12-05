import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeSupabase, FakeCall, FakeResult } from '../helpers/fakeSupabase';

let fake = createFakeSupabase(() => ({ data: null }));
vi.mock('../../src/config/supabase', () => ({ supabaseAdmin: () => fake.client }));
vi.mock('../../src/config/env', () => ({ env: { frontendUrl: 'https://app.test', logLevel: 'silent', isProduction: false, nodeEnv: 'test' } }));
vi.mock('../../src/modules/analytics/analytics.service', () => ({ trackEvent: vi.fn() }));
const enqueue = vi.fn();
vi.mock('../../src/jobs/queues', () => ({ enqueue: (...a: unknown[]) => enqueue(...a) }));
const verifyTransaction = vi.fn();
vi.mock('../../src/modules/billing/providers/flutterwave.provider', () => ({
  flutterwaveProvider: { name: 'flutterwave', verifyTransaction: (...a: unknown[]) => verifyTransaction(...a) },
}));

import { confirmCheckout, getCheckoutStatus } from '../../src/modules/billing/billing.service';
import { processWebhookEventHandler } from '../../src/jobs/workers/processWebhookEvent.worker';
import { sweepWebhookEventsHandler } from '../../src/jobs/workers/sweepWebhookEvents.worker';
import { webhookEventKey } from '../../src/modules/billing/webhook.routes';
import { ProviderUnavailableError } from '../../src/modules/billing/paymentProvider.interface';
import { paymentMatchesPlan } from '../../src/modules/billing/paymentChecks';

const PLAN = { price_amount: 29, currency: 'USD' };
const SUB = { id: 's1', workspace_id: 'w1', plan_id: 'p1', plans: PLAN };
const paid = { success: true, outcome: 'successful', amount: 29, currency: 'USD', providerTxId: '77' };
const use = (r: (c: FakeCall) => FakeResult | undefined) => {
  fake = createFakeSupabase((c) => r(c) ?? { data: null });
};
const rpcCalls = () => fake.calls.filter((c) => c.op === 'rpc' && c.table === 'reconcile_successful_payment');

beforeEach(() => {
  vi.clearAllMocks();
  enqueue.mockResolvedValue('j');
  use(() => undefined);
});

describe('paymentMatchesPlan (BL-08)', () => {
  it('requires at least the price, in the plan currency', () => {
    expect(paymentMatchesPlan({ amount: 29, currency: 'usd' }, PLAN)).toBe(true);
    expect(paymentMatchesPlan({ amount: 30, currency: 'USD' }, PLAN)).toBe(true);
    expect(paymentMatchesPlan({ amount: 28.99, currency: 'USD' }, PLAN)).toBe(false);
    expect(paymentMatchesPlan({ amount: 29, currency: 'NGN' }, PLAN)).toBe(false);
    expect(paymentMatchesPlan({}, PLAN)).toBe(false);
  });
});

describe('confirmCheckout (BL-07, BL-04, BL-08)', () => {
  const resolver = (over: Partial<Record<string, FakeResult>> = {}) => (c: FakeCall): FakeResult | undefined => {
    if (c.table === 'payment_transactions') return over.payment ?? { data: null };
    if (c.table === 'subscriptions' && c.op === 'select') return over.sub ?? { data: SUB };
    return undefined;
  };

  it('already activated by the webhook: success, no provider call, no 404', async () => {
    use(resolver({ payment: { data: { id: 'pt1' } }, sub: { data: null } }));
    await expect(confirmCheckout('w1', 'r')).resolves.toEqual({ success: true, status: 'active' });
    expect(verifyTransaction).not.toHaveBeenCalled();
  });

  it('provider still processing or not aware yet -> pending, nothing written', async () => {
    use(resolver());
    for (const outcome of ['pending', 'not_found']) {
      verifyTransaction.mockResolvedValueOnce({ success: false, outcome });
      await expect(confirmCheckout('w1', 'r')).resolves.toEqual({ success: false, status: 'pending' });
    }
    expect(rpcCalls()).toHaveLength(0);
  });

  it('provider unreachable -> 503 (never "payment failed")', async () => {
    use(resolver());
    verifyTransaction.mockRejectedValue(new ProviderUnavailableError('down'));
    await expect(confirmCheckout('w1', 'r')).rejects.toMatchObject({ status: 503 });
  });

  it('provider says failed -> 400', async () => {
    use(resolver());
    verifyTransaction.mockResolvedValue({ success: false, outcome: 'failed' });
    await expect(confirmCheckout('w1', 'r')).rejects.toMatchObject({ status: 400 });
  });

  it('paid the wrong amount -> refused, audited, not activated', async () => {
    use(resolver());
    verifyTransaction.mockResolvedValue({ ...paid, amount: 1 });
    await expect(confirmCheckout('w1', 'r')).rejects.toMatchObject({ status: 400 });
    expect(rpcCalls()).toHaveLength(0);
    expect(fake.calls.some((c) => c.table === 'audit_log' && (c.payload as any).action === 'payment_amount_mismatch')).toBe(true);
  });

  it('correct payment activates once through the atomic RPC', async () => {
    use(resolver());
    verifyTransaction.mockResolvedValue(paid);
    await expect(confirmCheckout('w1', 'r')).resolves.toEqual({ success: true, status: 'active' });
    expect(rpcCalls()).toHaveLength(1);
    expect((rpcCalls()[0].payload as any).p_provider_tx_ref).toBe('r');
  });

  it('GET status is read-only', async () => {
    use(resolver({ payment: { data: null } }));
    await expect(getCheckoutStatus('w1', 'r')).resolves.toEqual({ success: false, status: 'pending' });
    use(resolver({ payment: { data: { id: 'x' } } }));
    await expect(getCheckoutStatus('w1', 'r')).resolves.toEqual({ success: true, status: 'active' });
    expect(verifyTransaction).not.toHaveBeenCalled();
    expect(fake.calls.every((c) => c.op === 'select')).toBe(true);
  });
});

describe('process_webhook_event (BL-04)', () => {
  const event = (over = {}) => ({ id: 'e1', processed: false, attempts: 0, payload: { data: { tx_ref: 'r' } }, ...over });
  const job = { data: { webhookEventId: 'e1' } } as any;
  const base = (over: { event?: unknown; payment?: unknown; sub?: unknown } = {}) => (c: FakeCall): FakeResult | undefined => {
    if (c.table === 'webhook_events' && c.op === 'select') return { data: over.event ?? event() };
    if (c.table === 'payment_transactions') return { data: over.payment ?? null };
    if (c.table === 'subscriptions') return { data: 'sub' in over ? over.sub : SUB };
    return undefined;
  };
  const processedUpdates = () => fake.calls.filter((c) => c.table === 'webhook_events' && c.op === 'update' && (c.payload as any).processed === true);

  it('provider unreachable: throws for retry, NOT marked processed, no failure email', async () => {
    use(base());
    verifyTransaction.mockRejectedValue(new ProviderUnavailableError('down'));
    await expect(processWebhookEventHandler(job)).rejects.toThrow();
    expect(processedUpdates()).toHaveLength(0);
    expect(enqueue).not.toHaveBeenCalled();
    expect(fake.calls.some((c) => c.table === 'webhook_events' && c.op === 'update' && (c.payload as any).last_error)).toBe(true);
  });

  it('provider says failed: failure email + processed', async () => {
    use(base());
    verifyTransaction.mockResolvedValue({ success: false, outcome: 'failed' });
    await processWebhookEventHandler(job);
    expect(enqueue).toHaveBeenCalledWith('notifications', 'send_payment_failed_email', { workspaceId: 'w1' });
    expect(processedUpdates()).toHaveLength(1);
  });

  it('pending at the provider: retry, not processed', async () => {
    use(base());
    verifyTransaction.mockResolvedValue({ success: false, outcome: 'pending' });
    await expect(processWebhookEventHandler(job)).rejects.toThrow(/pending/);
    expect(processedUpdates()).toHaveLength(0);
  });

  it('paid but no subscription yet: retry — never silently marked processed', async () => {
    use(base({ sub: null }));
    verifyTransaction.mockResolvedValue(paid);
    await expect(processWebhookEventHandler(job)).rejects.toThrow(/no pending subscription/);
    expect(processedUpdates()).toHaveLength(0);
    expect(rpcCalls()).toHaveLength(0);
  });

  it('already recorded (renewal / confirm / earlier run): processed without touching the provider', async () => {
    use(base({ payment: { id: 'pt' } }));
    await processWebhookEventHandler(job);
    expect(verifyTransaction).not.toHaveBeenCalled();
    expect(processedUpdates()).toHaveLength(1);
  });

  it('amount mismatch: not activated, flagged and dead-lettered', async () => {
    use(base());
    verifyTransaction.mockResolvedValue({ ...paid, amount: 1 });
    await processWebhookEventHandler(job);
    expect(rpcCalls()).toHaveLength(0);
    expect(fake.calls.some((c) => c.table === 'webhook_events' && c.op === 'update' && (c.payload as any).dead_lettered_at)).toBe(true);
  });

  it('good payment reconciles once and marks processed', async () => {
    use(base());
    verifyTransaction.mockResolvedValue(paid);
    await processWebhookEventHandler(job);
    expect(rpcCalls()).toHaveLength(1);
    expect(processedUpdates()).toHaveLength(1);
  });

  it('a dead-lettered or processed event is ignored', async () => {
    use(base({ event: event({ dead_lettered_at: 'x' }) }));
    await processWebhookEventHandler(job);
    expect(verifyTransaction).not.toHaveBeenCalled();
  });
});

describe('webhook dedupe key (BL-15)', () => {
  it('same event redelivered -> same key; a later event/status for the same transaction -> different key', () => {
    const a = { event: 'charge.completed', data: { id: 5, status: 'successful' } };
    expect(webhookEventKey(a)).toBe(webhookEventKey(JSON.parse(JSON.stringify(a))));
    expect(webhookEventKey({ event: 'charge.completed', data: { id: 5, status: 'failed' } })).not.toBe(webhookEventKey(a));
    expect(webhookEventKey({ event: 'refund.completed', data: { id: 5, status: 'successful' } })).not.toBe(webhookEventKey(a));
  });
  it('with no transaction id the key is a body hash, stable across time (not Date.now)', () => {
    const b = { event: 'x', foo: 1 };
    expect(webhookEventKey(b)).toBe(webhookEventKey({ ...b }));
  });
});

describe('sweep_webhook_events (BL-03)', () => {
  it('re-enqueues stale unprocessed events with a window-scoped key; dead-letters ones older than 24h', async () => {
    const now = Date.now();
    use((c) =>
      c.table === 'webhook_events' && c.op === 'select'
        ? { data: [
            { id: 'e-new', received_at: new Date(now - 10 * 60_000).toISOString() },
            { id: 'e-old', received_at: new Date(now - 30 * 3600_000).toISOString(), last_error: 'x' },
          ] }
        : undefined
    );
    await sweepWebhookEventsHandler();
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith('billing', 'process_webhook_event', { webhookEventId: 'e-new' }, { idempotencyKey: expect.stringMatching(/^webhook-e-new-w\d+$/) });
    const dl = fake.calls.find((c) => c.table === 'webhook_events' && c.op === 'update' && (c.payload as any).dead_lettered_at);
    expect(JSON.stringify(dl?.filters)).toContain('e-old');
  });

  it('a persisted event whose enqueue failed is picked up (exactly one job for it)', async () => {
    use((c) => (c.table === 'webhook_events' && c.op === 'select' ? { data: [{ id: 'e1', received_at: new Date(Date.now() - 5 * 60_000).toISOString() }] } : undefined));
    await sweepWebhookEventsHandler();
    await sweepWebhookEventsHandler();
    const keys = enqueue.mock.calls.map((c) => c[3].idempotencyKey);
    expect(new Set(keys).size).toBe(1); // same 5-minute window -> same key -> BullMQ dedupes
  });
});
