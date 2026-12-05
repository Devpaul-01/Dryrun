import { beforeEach, describe, expect, it, vi } from 'vitest';

const get = vi.fn();
const post = vi.fn();
vi.mock('axios', async (orig) => {
  const actual = (await orig()) as { default: Record<string, unknown> };
  return { default: { ...actual.default, get: (...a: unknown[]) => get(...a), post: (...a: unknown[]) => post(...a) } };
});
vi.mock('../../src/config/env', () => ({ env: { logLevel: 'silent', flutterwave: { secretKey: 'sk', webhookSecretHash: 'h' } } }));

import { flutterwaveProvider as fw } from '../../src/modules/billing/providers/flutterwave.provider';
import { ProviderUnavailableError } from '../../src/modules/billing/paymentProvider.interface';

const axiosErr = (status?: number, data?: unknown) => Object.assign(new Error('x'), { isAxiosError: true, response: status ? { status, data } : undefined });
const ok = (data: Record<string, unknown>) => ({ data: { status: 'success', data } });

beforeEach(() => vi.clearAllMocks());

describe('verifyTransaction (BL-04, BL-10)', () => {
  it('passes a timeout to every call', async () => {
    get.mockResolvedValue(ok({ status: 'successful', id: 1, tx_ref: 'r', amount: 5, currency: 'USD' }));
    await fw.verifyTransaction('r');
    expect(get.mock.calls[0][1].timeout).toBeGreaterThan(0);
  });

  it('maps the provider’s own answers to outcomes', async () => {
    get.mockResolvedValueOnce(ok({ status: 'successful', id: 7, tx_ref: 'r', amount: 5, currency: 'USD', card: { token: 'tok' } }));
    await expect(fw.verifyTransaction('r')).resolves.toMatchObject({ success: true, outcome: 'successful', providerTxId: '7', cardToken: 'tok' });
    get.mockResolvedValueOnce(ok({ status: 'failed', tx_ref: 'r' }));
    await expect(fw.verifyTransaction('r')).resolves.toMatchObject({ success: false, outcome: 'failed' });
    get.mockResolvedValueOnce(ok({ status: 'pending', tx_ref: 'r' }));
    await expect(fw.verifyTransaction('r')).resolves.toMatchObject({ success: false, outcome: 'pending' });
    get.mockRejectedValueOnce(axiosErr(404));
    await expect(fw.verifyTransaction('r')).resolves.toMatchObject({ success: false, outcome: 'not_found' });
    get.mockRejectedValueOnce(axiosErr(400, { message: 'No transaction was found for this id' }));
    await expect(fw.verifyTransaction('r')).resolves.toMatchObject({ outcome: 'not_found' });
  });

  it('a timeout, network error, 5xx or auth error THROWS — it is never a failed payment', async () => {
    for (const e of [axiosErr(), axiosErr(500), axiosErr(401), new Error('timeout of 15000ms exceeded')]) {
      get.mockRejectedValueOnce(e);
      await expect(fw.verifyTransaction('r')).rejects.toBeInstanceOf(ProviderUnavailableError);
    }
  });

  it('refuses a response for a different reference', async () => {
    get.mockResolvedValue(ok({ status: 'successful', id: 1, tx_ref: 'OTHER', amount: 5, currency: 'USD' }));
    await expect(fw.verifyTransaction('r')).rejects.toBeInstanceOf(ProviderUnavailableError);
  });
});

describe('chargeRenewal (BL-05)', () => {
  it('sends the caller’s reference to the provider and a timeout', async () => {
    post.mockResolvedValue({ data: { status: 'success' } });
    get.mockResolvedValue(ok({ status: 'successful', id: 1, tx_ref: 'ref-1', amount: 5, currency: 'USD' }));
    const r = await fw.chargeRenewal('tok', 5, 'USD', 'a@b.co', 'ref-1');
    expect(post.mock.calls[0][1].tx_ref).toBe('ref-1');
    expect(post.mock.calls[0][2].timeout).toBeGreaterThan(0);
    expect(r).toMatchObject({ success: true, outcome: 'successful' });
  });

  it('a definitive 4xx rejection is a failed charge', async () => {
    post.mockRejectedValue(axiosErr(400));
    await expect(fw.chargeRenewal('tok', 5, 'USD', 'a@b.co', 'r')).resolves.toMatchObject({ success: false, outcome: 'failed' });
    expect(get).not.toHaveBeenCalled();
  });

  it('a timeout on the charge asks the provider about THAT reference: found -> success', async () => {
    post.mockRejectedValue(axiosErr());
    get.mockResolvedValue(ok({ status: 'successful', id: 1, tx_ref: 'r', amount: 5, currency: 'USD' }));
    await expect(fw.chargeRenewal('tok', 5, 'USD', 'a@b.co', 'r')).resolves.toMatchObject({ success: true });
  });

  it('a timeout with nothing found, or an unreachable verify, is UNKNOWN (never "failed")', async () => {
    post.mockRejectedValue(axiosErr());
    get.mockRejectedValueOnce(axiosErr(404));
    await expect(fw.chargeRenewal('tok', 5, 'USD', 'a@b.co', 'r')).resolves.toMatchObject({ success: false, outcome: 'unknown' });
    get.mockRejectedValueOnce(axiosErr(500));
    await expect(fw.chargeRenewal('tok', 5, 'USD', 'a@b.co', 'r')).resolves.toMatchObject({ success: false, outcome: 'unknown' });
  });
});

describe('refund (BL-09, BL-10)', () => {
  it('distinguishes a definitive refusal from an unknown outcome', async () => {
    post.mockRejectedValueOnce(axiosErr(400));
    await expect(fw.refund('9')).resolves.toEqual({ success: false });
    post.mockRejectedValueOnce(axiosErr());
    await expect(fw.refund('9')).resolves.toEqual({ success: false, unknown: true });
    post.mockResolvedValueOnce({ data: {} });
    await expect(fw.refund('9')).resolves.toEqual({ success: true });
    expect(post.mock.calls[0][2].timeout).toBeGreaterThan(0);
  });
});
