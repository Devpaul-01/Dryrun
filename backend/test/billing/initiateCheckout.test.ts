import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeSupabase, FakeCall } from '../helpers/fakeSupabase';

let fake = createFakeSupabase(() => ({ data: null }));
vi.mock('../../src/config/supabase', () => ({ supabaseAdmin: () => fake.client }));
vi.mock('../../src/config/env', () => ({ env: { frontendUrl: 'https://app.test', logLevel: 'silent', isProduction: false, nodeEnv: 'test' } }));
vi.mock('../../src/modules/analytics/analytics.service', () => ({ trackEvent: vi.fn() }));

const createCustomer = vi.fn();
const initiateCharge = vi.fn();
vi.mock('../../src/modules/billing/providers/flutterwave.provider', () => ({
  flutterwaveProvider: {
    name: 'flutterwave',
    createCustomer: (...a: unknown[]) => createCustomer(...a),
    initiateCharge: (...a: unknown[]) => initiateCharge(...a),
  },
}));

import { initiateCheckout } from '../../src/modules/billing/billing.service';

const PLAN = { id: 'plan-1', key: 'pro', price_amount: 29, currency: 'USD' };

function resolver(opts: { live?: Array<{ status: string }>; insertError?: unknown }) {
  return (call: FakeCall) => {
    if (call.table === 'plans') return { data: PLAN };
    if (call.table === 'subscriptions' && call.op === 'select') return { data: opts.live ?? [] };
    if (call.table === 'subscriptions' && call.op === 'insert') return { error: opts.insertError ?? null };
    return { data: null };
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  createCustomer.mockResolvedValue({ providerCustomerId: 'cust-1' });
  initiateCharge.mockResolvedValue({ provider_tx_ref: 'dryrun-pro-1', checkout_url: 'https://pay.test' });
});

describe('initiateCheckout guards (BL-02)', () => {
  it('rejects with 409 and never calls the provider when the workspace already has an active subscription', async () => {
    fake = createFakeSupabase(resolver({ live: [{ status: 'active' }] }));
    await expect(initiateCheckout('ws-1', 'pro', 'a@b.co')).rejects.toMatchObject({ status: 409 });
    expect(createCustomer).not.toHaveBeenCalled();
    expect(initiateCharge).not.toHaveBeenCalled();
  });

  it('allows a past_due workspace to check out again to recover', async () => {
    fake = createFakeSupabase(resolver({ live: [{ status: 'past_due' }] }));
    await expect(initiateCheckout('ws-1', 'pro', 'a@b.co')).resolves.toMatchObject({ provider_tx_ref: 'dryrun-pro-1' });
  });

  it('records the pending subscription with the provider tx ref', async () => {
    fake = createFakeSupabase(resolver({}));
    await initiateCheckout('ws-1', 'pro', 'a@b.co');
    const insert = fake.calls.find((c) => c.op === 'insert');
    expect(insert?.payload).toMatchObject({ workspace_id: 'ws-1', status: 'incomplete', pending_tx_ref: 'dryrun-pro-1' });
  });

  it('fails instead of returning a payment link when the pending row cannot be saved', async () => {
    fake = createFakeSupabase(resolver({ insertError: { message: 'boom' } }));
    await expect(initiateCheckout('ws-1', 'pro', 'a@b.co')).rejects.toMatchObject({ status: 500 });
  });
});
