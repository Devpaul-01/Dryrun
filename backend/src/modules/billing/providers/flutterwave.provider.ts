import axios from 'axios';
import { createHash, randomBytes } from 'crypto';
import { env } from '../../../config/env';
import { createLogger } from '../../../config/logger';
import {
  PaymentProvider,
  ProviderCustomerRef,
  CheckoutRef,
  VerificationResult,
  RefundResult,
  ProviderUnavailableError,
} from '../paymentProvider.interface';

const log = createLogger('flutterwave-provider');
const BASE_URL = 'https://api.flutterwave.com/v3';
// AUDIT FIX (BL-10): every provider call has a timeout; a hung provider must not pin a request handler or
// a billing worker slot.
const REQUEST_TIMEOUT_MS = Number(process.env.FLUTTERWAVE_TIMEOUT_MS ?? 15_000);
const authed = () => ({ timeout: REQUEST_TIMEOUT_MS, headers: { Authorization: `Bearer ${env.flutterwave.secretKey}` } });

/**
 * Flutterwave's recurring-billing support is NOT uniform across payment
 * methods/countries — tokenized card re-charge works for many card
 * schemes, but bank transfer and mobile money generally don't support
 * silent recurring re-charge the same way. This is why `chargeRenewal`
 * is a distinct, explicit method rather than something implicitly handled
 * by a provider-side "subscription" object — renewal is orchestrated by
 * an explicit scheduled job (jobs/workers/attemptRenewalCharge.worker.ts),
 * never assumed to happen automatically on Flutterwave's side.
 */
export const flutterwaveProvider: PaymentProvider = {
  name: 'flutterwave',

  async createCustomer(email: string, _name: string): Promise<ProviderCustomerRef> {
    // Flutterwave does not require pre-creating a customer object the way
    // Stripe does — the customer is implicit in each charge's payload. We
    // use the email as the stable reference.
    return { providerCustomerId: email };
  },

  async initiateCharge(input): Promise<CheckoutRef> {
    const txRef = `dryrun-${input.planKey}-${Date.now()}-${randomBytes(3).toString('hex')}`;
    try {
      const response = await axios.post(
        `${BASE_URL}/payments`,
        {
          tx_ref: txRef,
          amount: input.amount,
          currency: input.currency,
          redirect_url: input.redirectUrl,
          customer: { email: input.customerRef.providerCustomerId },
          customizations: { title: 'DryRun Subscription' },
        },
        authed()
      );
      return { checkout_url: response.data.data.link, provider_tx_ref: txRef };
    } catch (err) {
      throw new ProviderUnavailableError('Could not start the payment with the provider', err);
    }
  },

  /**
   * AUDIT FIX (BL-04, BL-10): a request that cannot be completed (timeout, network, 5xx, auth problem)
   * THROWS ProviderUnavailableError so callers retry; it is never reported as a failed payment. Only the
   * provider's own answer produces an outcome.
   */
  async verifyTransaction(providerTxRef: string): Promise<VerificationResult> {
    let data: any;
    try {
      const response = await axios.get(`${BASE_URL}/transactions/verify_by_reference`, {
        params: { tx_ref: providerTxRef },
        ...authed(),
      });
      data = response.data?.data;
    } catch (err) {
      const status = axios.isAxiosError(err) ? err.response?.status : undefined;
      const message = axios.isAxiosError(err) ? String(err.response?.data?.message ?? '') : '';
      if (status === 404 || (status === 400 && /no transaction/i.test(message))) {
        return { success: false, outcome: 'not_found' };
      }
      log.error({ err, providerTxRef, status }, 'Flutterwave transaction verification could not be completed');
      throw new ProviderUnavailableError('Could not verify the transaction with the provider', err);
    }
    if (!data) return { success: false, outcome: 'not_found' };
    if (data.tx_ref && data.tx_ref !== providerTxRef) {
      log.error({ providerTxRef, returned: data.tx_ref }, 'ALERT: provider returned a different transaction reference');
      throw new ProviderUnavailableError('Provider returned a mismatched transaction');
    }
    if (data.status === 'successful') {
      return {
        success: true,
        outcome: 'successful',
        providerTxId: String(data.id),
        amount: data.amount,
        currency: data.currency,
        cardToken: data.card?.token, // present only for tokenizable card charges
      };
    }
    return { success: false, outcome: data.status === 'failed' ? 'failed' : 'pending' };
  },

  async chargeRenewal(cardToken: string, amount: number, currency: string, customerEmail: string, txRef: string): Promise<VerificationResult> {
    let postFailure: unknown = null;
    let postHadResponse = false;
    try {
      const response = await axios.post(
        `${BASE_URL}/tokenized-charges`,
        { token: cardToken, currency, amount, email: customerEmail, tx_ref: txRef },
        authed()
      );
      postHadResponse = true;
      if (response.data?.status !== 'success') return { success: false, outcome: 'failed' };
    } catch (err) {
      postFailure = err;
      postHadResponse = axios.isAxiosError(err) && !!err.response;
      // A definitive rejection (4xx) means no charge was made — e.g. a payment method without recurring support.
      if (postHadResponse && (err as any).response.status < 500) {
        log.warn({ err: (err as Error).message, txRef }, 'Tokenized renewal charge rejected');
        return { success: false, outcome: 'failed' };
      }
    }
    // Timeout / network / 5xx / accepted: the charge may exist. Ask the provider about THIS reference.
    try {
      const verified = await flutterwaveProvider.verifyTransaction(txRef);
      if (verified.outcome === 'not_found' && postFailure) return { success: false, outcome: 'unknown' };
      return verified;
    } catch {
      return { success: false, outcome: 'unknown' };
    }
  },

  async cancelSubscription(): Promise<void> {
    // No provider-side subscription object to cancel (see class comment) —
    // cancellation is purely a local `subscriptions.status` transition,
    // handled in billing.service.ts.
  },

  async refund(providerTxId: string): Promise<RefundResult> {
    try {
      await axios.post(`${BASE_URL}/transactions/${encodeURIComponent(providerTxId)}/refund`, {}, authed());
      return { success: true };
    } catch (err) {
      const definitive = axios.isAxiosError(err) && !!err.response && err.response.status < 500;
      log.error({ err, providerTxId, definitive }, 'Refund failed');
      // A timeout / 5xx does not say whether the refund happened, so the caller must not assume it did not.
      return definitive ? { success: false } : { success: false, unknown: true };
    }
  },

  // FIX (audit finding L1): parameter renamed from `rawBody` to match the
  // interface's renamed parameter — this implementation never reads it at
  // all (Flutterwave's verif-hash header is compared directly against a
  // static pre-shared secret, no HMAC-over-body), so the old name's
  // byte-exact implication was always misleading for this provider
  // specifically. See paymentProvider.interface.ts's own comment on this
  // method for the full rationale and what a future HMAC-verifying
  // provider would need instead.
  verifyWebhookSignature(_bodyForVerification: string, signatureHeader: string | undefined): boolean {
    if (!signatureHeader) return false;
    // Flutterwave sends a pre-shared hash in the verif-hash header, compared
    // directly (not HMAC-computed from the body) — constant-time compare
    // to avoid a timing side-channel.
    const expected = env.flutterwave.webhookSecretHash;
    if (!expected) return false;
    return timingSafeEqualStrings(signatureHeader, expected);
  },
};

function timingSafeEqualStrings(a: string, b: string): boolean {
  const hashA = createHash('sha256').update(a).digest();
  const hashB = createHash('sha256').update(b).digest();
  if (hashA.length !== hashB.length) return false;
  let diff = 0;
  for (let i = 0; i < hashA.length; i++) diff |= hashA[i] ^ hashB[i];
  return diff === 0;
}
