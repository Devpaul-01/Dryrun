import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeSupabase, FakeCall, FakeResult } from '../helpers/fakeSupabase';

let fake = createFakeSupabase(() => ({ data: null }));
const signInWithPassword = vi.fn();
vi.mock('../../src/config/supabase', () => ({
  supabaseAdmin: () => ({
    from: fake.client.from.bind(fake.client),
    rpc: fake.client.rpc.bind(fake.client),
  }),
  // session-creating auth calls use their own per-call client, never the shared admin client
  supabaseAuthClient: () => ({ auth: { signInWithPassword } }),
}));
const env = vi.hoisted(() => ({ logLevel: 'silent', isProduction: false, nodeEnv: 'test', frontendUrl: 'http://x', emailLinkBaseUrl: 'http://x', authTokenCacheTtlSeconds: 30, defaults: {} }));
vi.mock('../../src/config/env', () => ({ env }));
vi.mock('../../src/modules/analytics/analytics.service', () => ({ trackEvent: vi.fn() }));
vi.mock('../../src/modules/notifications/email.service', () => ({ sendEmail: vi.fn(), buildVerificationEmailHtml: () => '' }));

import * as authService from '../../src/modules/auth/auth.service';
import * as billing from '../../src/modules/billing/billing.service';

const use = (r: (c: FakeCall) => FakeResult | undefined) => {
  fake = createFakeSupabase((c) => r(c) ?? { data: null });
};

beforeEach(() => {
  vi.clearAllMocks();
  use(() => undefined);
});

describe('cancelSubscription (AW-09 support)', () => {
  it('does not re-cancel (or claim) a subscription that is already pending cancellation', async () => {
    use((c) =>
      c.table === 'subscriptions' && c.op === 'select'
        ? { data: [{ id: 's1', status: 'active', canceled_at: '2026-01-01', current_period_end: '2026-02-01' }] }
        : undefined
    );
    const res = await billing.cancelSubscription('w1');
    expect(res.subscription_id).toBeUndefined();
    expect(fake.calls.some((c) => c.table === 'subscriptions' && c.op === 'update')).toBe(false);
  });
});

describe('recoverAccount restores subscriptions cancelled by deletion (AW-09)', () => {
  const recentlyDeleted = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  beforeEach(() => {
    signInWithPassword.mockResolvedValue({ data: { session: { access_token: 't' }, user: { id: 'u1' } }, error: null });
  });

  it('clears canceled_at only on the subscriptions listed in the deletion audit row', async () => {
    use((c) => {
      if (c.table === 'users' && c.op === 'select') return { data: { id: 'u1', deleted_at: recentlyDeleted } };
      if (c.table === 'audit_log' && c.op === 'select') return { data: { metadata: { canceled_subscription_ids: ['s1'] } } };
      return undefined;
    });
    await authService.recoverAccount('a@x.co', 'pw');
    const upd = fake.calls.find((c) => c.table === 'subscriptions' && c.op === 'update');
    expect(upd?.payload).toEqual({ canceled_at: null });
    expect(JSON.stringify(upd?.filters)).toContain('s1');
  });

  it('touches no subscription when the deletion cancelled none', async () => {
    use((c) => {
      if (c.table === 'users' && c.op === 'select') return { data: { id: 'u1', deleted_at: recentlyDeleted } };
      if (c.table === 'audit_log' && c.op === 'select') return { data: { metadata: { canceled_subscription_ids: [] } } };
      return undefined;
    });
    await authService.recoverAccount('a@x.co', 'pw');
    expect(fake.calls.some((c) => c.table === 'subscriptions')).toBe(false);
  });
});
