export interface ProviderCustomerRef {
  providerCustomerId: string;
}

/**
 * FIX (HIGH-5): fields renamed from checkoutUrl/providerTxRef to
 * snake_case — this is the shape POST /billing/checkout returns directly
 * to the client (billing.routes.ts does `res.status(201).json(checkout)`
 * with no remapping), and it was the one place in the entire API that
 * broke from the otherwise-universal snake_case convention.
 */
export interface CheckoutRef {
  checkout_url: string;
  provider_tx_ref: string;
}

/**
 * AUDIT FIX (BL-04): what the provider actually said about a transaction.
 *  - successful: charged
 *  - failed: the provider says the payment failed (definitive)
 *  - pending: still being processed (not an outcome yet)
 *  - not_found: the provider has no such reference (yet)
 *  - unknown: the request itself could not be completed (only from chargeRenewal: the charge may or may not have happened)
 * "Could not reach the provider" is NOT an outcome: verifyTransaction throws ProviderUnavailableError for it.
 */
export type VerificationOutcome = 'successful' | 'failed' | 'pending' | 'not_found' | 'unknown';

export class ProviderUnavailableError extends Error {
  constructor(message: string, public readonly cause?: unknown) {
    super(message);
    this.name = 'ProviderUnavailableError';
  }
}

export interface VerificationResult {
  success: boolean;
  outcome: VerificationOutcome;
  providerTxId?: string;
  amount?: number;
  currency?: string;
  cardToken?: string; // present only when the payment method supports tokenized recurring charge
}

export interface RefundResult {
  success: boolean;
  /** true when the request could not be completed, so the refund may or may not have happened. */
  unknown?: boolean;
}

/**
 * Flutterwave is the first concrete implementation. Application code
 * (billing.service / webhook handling / renewal job) never calls the
 * Flutterwave SDK/API directly — only this interface. A second provider
 * (Stripe/Paystack) is added later purely by implementing this contract;
 * no billing logic elsewhere changes (architecture doc §14.1).
 */
export interface PaymentProvider {
  name: string;
  createCustomer(email: string, name: string): Promise<ProviderCustomerRef>;
  initiateCharge(input: {
    customerRef: ProviderCustomerRef;
    amount: number;
    currency: string;
    planKey: string;
    redirectUrl: string;
  }): Promise<CheckoutRef>;
  verifyTransaction(providerTxRef: string): Promise<VerificationResult>;
  /**
   * Charges a stored token for a renewal. Throws with a distinct error if
   * the original payment method does not support tokenized recurring
   * charge (bank transfer, some mobile money) — callers must handle that
   * case by falling back to a payment-reminder flow, not treat it as a
   * generic failure (architecture doc §14.2).
   *
   * FIX (MED-4): now takes the real customer email explicitly, matching
   * initiateCharge's use of the real customer email — the Flutterwave
   * implementation used to hardcode a placeholder address for every
   * renewal charge regardless of who was actually being billed.
   */
  /**
   * AUDIT FIX (BL-05): `txRef` is chosen by the caller (deterministic per subscription + period + attempt)
   * so a retry after a crash refers to the SAME provider transaction and can be verified instead of repeated.
   */
  chargeRenewal(cardToken: string, amount: number, currency: string, customerEmail: string, txRef: string): Promise<VerificationResult>;
  cancelSubscription(providerSubscriptionId: string): Promise<void>;
  refund(providerTxId: string): Promise<RefundResult>;
  /**
   * FIX (audit finding L1): the parameter here was previously named
   * `rawBody` and typed `string`, implying a byte-exact guarantee this
   * codebase's only current implementation (Flutterwave) neither needs
   * nor receives — webhook.routes.ts passes an already-parsed-then-
   * reserialized `JSON.stringify(req.body)`, and flutterwaveProvider's
   * own implementation never actually reads this parameter at all: it
   * compares the `verif-hash` header directly against a static
   * pre-shared secret, with no HMAC-over-body computation. That's not a
   * live bug for Flutterwave specifically, but the old name/type
   * implied a contract this codebase doesn't actually uphold today.
   *
   * If a FUTURE provider needs true HMAC-over-body verification (unlike
   * Flutterwave), it will need its own raw-body mount ahead of the
   * global express.json() middleware — see modules/auth/emailHook.
   * routes.ts's own header comment for exactly why re-serialized JSON
   * isn't a safe substitute for the original request bytes, and for the
   * express.raw() mounting pattern that provider's webhook route would
   * need to follow (webhook.routes.ts is not currently mounted this way).
   */
  verifyWebhookSignature(bodyForVerification: string, signatureHeader: string | undefined): boolean;
}
