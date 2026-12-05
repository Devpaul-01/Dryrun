import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeSupabase, FakeCall, FakeResult } from '../helpers/fakeSupabase';

let fake = createFakeSupabase(() => ({ data: null }));
vi.mock('../../src/config/supabase', () => ({ supabaseAdmin: () => fake.client }));
const envMock = vi.hoisted(() => ({ env: { logLevel: 'silent', isProduction: false, nodeEnv: 'test', expoAccessToken: '', email: { provider: 'resend', from: 'a@b.c', resendApiKey: 'k', smtp: {} } } }));
vi.mock('../../src/config/env', () => envMock);

const resendSend = vi.hoisted(() => vi.fn());
vi.mock('resend', () => ({ Resend: class { emails = { send: resendSend }; } }));

const expo = vi.hoisted(() => ({
  send: vi.fn(),
  receipts: vi.fn(),
}));
vi.mock('expo-server-sdk', () => ({
  Expo: class {
    static isExpoPushToken = (t: string) => t.startsWith('ExponentPushToken');
    chunkPushNotifications = (m: unknown[]) => [m];
    chunkPushNotificationReceiptIds = (ids: string[]) => [ids];
    sendPushNotificationsAsync = expo.send;
    getPushNotificationReceiptsAsync = expo.receipts;
  },
}));

import { sendEmail, EmailDeliveryError } from '../../src/modules/notifications/email.service';
import { notify } from '../../src/modules/notifications/notifications.service';
import { registerPushToken, sendPush, checkPushReceipts } from '../../src/modules/notifications/push.service';

const use = (r: (c: FakeCall) => FakeResult | undefined) => {
  fake = createFakeSupabase((c) => r(c) ?? { data: null });
};
const updates = () => fake.calls.filter((c) => c.table === 'notifications_log' && c.op === 'update').map((c) => c.payload as any);

beforeEach(() => {
  vi.clearAllMocks();
  resendSend.mockResolvedValue({ data: { id: 'e1' }, error: null });
  use(() => undefined);
});

describe('sendEmail via Resend (JC-06)', () => {
  const mail = { to: 'x@y.z', subject: 's', html: '<p/>' };
  it('succeeds when Resend returns data', async () => {
    await expect(sendEmail(mail)).resolves.toBeUndefined();
  });
  it('throws when Resend resolves with an error object (the SDK does not throw)', async () => {
    resendSend.mockResolvedValue({ data: null, error: { name: 'validation_error', message: 'bad from' } });
    await expect(sendEmail(mail)).rejects.toBeInstanceOf(EmailDeliveryError);
  });
  it('throws when the request itself fails', async () => {
    resendSend.mockRejectedValue(new Error('network'));
    await expect(sendEmail(mail)).rejects.toThrow(/Resend request failed: network/);
  });
});

describe('notify (JC-06, JC-07)', () => {
  const emailInput = { userId: 'u1', channel: 'email' as const, type: 't', title: 'Hi', body: 'b', emailHtml: '<p/>', dedupeKey: 'k1' };
  const withUser = (extra?: (c: FakeCall) => FakeResult | undefined) => (c: FakeCall) => {
    const e = extra?.(c);
    if (e) return e;
    if (c.table === 'notifications_log' && c.op === 'insert') return { data: { id: 'n1' } };
    if (c.table === 'users') return { data: { email: 'u@x.co' } };
    return undefined;
  };

  it('logs, sends, and marks the row delivered', async () => {
    use(withUser());
    await notify(emailInput);
    expect(resendSend).toHaveBeenCalledTimes(1);
    expect(updates().some((u) => u.delivered_at)).toBe(true);
  });

  it('a failed insert throws instead of being ignored', async () => {
    use(withUser((c) => (c.table === 'notifications_log' && c.op === 'insert' ? { error: { message: 'down', code: '57P01' } } : undefined)));
    await expect(notify(emailInput)).rejects.toThrow(/recording notification failed/);
    expect(resendSend).not.toHaveBeenCalled();
  });

  it('a retry after a delivered attempt is a no-op', async () => {
    use(withUser((c) => {
      if (c.table === 'notifications_log' && c.op === 'insert') return { error: { code: '23505', message: 'dup' } };
      if (c.table === 'notifications_log' && c.op === 'select') return { data: { id: 'n1', delivered_at: '2026-12-01T00:00:00Z' } };
      return undefined;
    }));
    await notify(emailInput);
    expect(resendSend).not.toHaveBeenCalled();
  });

  it('a retry after an UNdelivered attempt delivers using the existing row', async () => {
    use(withUser((c) => {
      if (c.table === 'notifications_log' && c.op === 'insert') return { error: { code: '23505', message: 'dup' } };
      if (c.table === 'notifications_log' && c.op === 'select') return { data: { id: 'n1', delivered_at: null } };
      return undefined;
    }));
    await notify(emailInput);
    expect(resendSend).toHaveBeenCalledTimes(1);
  });

  it('an email failure is recorded on the row and rethrown so the queue retries', async () => {
    use(withUser());
    resendSend.mockResolvedValue({ data: null, error: { name: 'rate_limit', message: 'slow down' } });
    await expect(notify(emailInput)).rejects.toBeInstanceOf(EmailDeliveryError);
    expect(updates().some((u) => /rate_limit/.test(u.delivery_error ?? ''))).toBe(true);
  });

  it('a push failure is recorded but does not fail the caller', async () => {
    use(withUser((c) => (c.table === 'push_tokens' ? { error: { message: 'db' } } : undefined)));
    await expect(notify({ ...emailInput, channel: 'push', emailHtml: undefined })).resolves.toBeUndefined();
    expect(updates().some((u) => u.delivery_error)).toBe(true);
  });
});

describe('push tokens and receipts (JC-07)', () => {
  it('registers a token by upserting on the token alone (moves it from a previous account)', async () => {
    await registerPushToken('u2', 'ExponentPushToken[abc]');
    const call = fake.calls.find((c) => c.table === 'push_tokens' && c.op === 'upsert')!;
    expect(call.options).toMatchObject({ onConflict: 'token' });
    expect(call.payload).toMatchObject({ user_id: 'u2', token: 'ExponentPushToken[abc]' });
  });

  it('stores accepted tickets for receipt checking and removes tokens rejected outright', async () => {
    use((c) => (c.table === 'push_tokens' && c.op === 'select' ? { data: [{ token: 'ExponentPushToken[a]' }, { token: 'ExponentPushToken[b]' }] } : undefined));
    expo.send.mockResolvedValue([{ status: 'ok', id: 't1' }, { status: 'error', details: { error: 'DeviceNotRegistered' } }]);
    await sendPush('u1', 't', 'b');
    const pending = fake.calls.find((c) => c.table === 'push_receipts_pending' && c.op === 'upsert')!;
    expect(pending.payload).toEqual([{ ticket_id: 't1', token: 'ExponentPushToken[a]' }]);
    const del = fake.calls.find((c) => c.table === 'push_tokens' && c.op === 'delete')!;
    expect(del.filters).toContainEqual(['eq', 'token', 'ExponentPushToken[b]']);
  });

  it('receipt check deletes dead tokens, clears resolved tickets, and drops expired ones', async () => {
    use((c) => {
      if (c.table === 'push_receipts_pending' && c.op === 'delete' && c.filters.some((f) => f[0] === 'lt')) return { data: [{ ticket_id: 'old' }] };
      if (c.table === 'push_receipts_pending' && c.op === 'select') return { data: [{ ticket_id: 't1', token: 'tokA' }, { ticket_id: 't2', token: 'tokB' }] };
      return undefined;
    });
    expo.receipts.mockResolvedValue({ t1: { status: 'ok' }, t2: { status: 'error', details: { error: 'DeviceNotRegistered' } } });
    const r = await checkPushReceipts();
    expect(r).toEqual({ checked: 2, removedTokens: 1, expired: 1 });
    expect(fake.calls.some((c) => c.table === 'push_tokens' && c.op === 'delete' && c.filters.some((f) => f[2] === 'tokB'))).toBe(true);
    const cleared = fake.calls.filter((c) => c.table === 'push_receipts_pending' && c.op === 'delete' && c.filters.some((f) => f[0] === 'in'));
    expect(cleared).toHaveLength(1);
  });

  it('a receipt API failure propagates (so the job retries) and keeps the tickets', async () => {
    use((c) => (c.table === 'push_receipts_pending' && c.op === 'select' ? { data: [{ ticket_id: 't1', token: 'a' }] } : undefined));
    expo.receipts.mockRejectedValue(new Error('expo down'));
    await expect(checkPushReceipts()).rejects.toThrow('expo down');
    expect(fake.calls.some((c) => c.table === 'push_receipts_pending' && c.op === 'delete' && c.filters.some((f) => f[0] === 'in'))).toBe(false);
  });
});
