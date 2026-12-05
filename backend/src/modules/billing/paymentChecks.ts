import type { VerificationResult } from './paymentProvider.interface';

/**
 * AUDIT FIX (BL-08): a verified payment only activates a subscription if it is for (at least) the plan's
 * price in the plan's currency. The amount is set server-side when the charge starts, so a mismatch means a
 * plan price changed mid-flight, a currency mix-up, or tampering: none of which should silently activate.
 */
export function paymentMatchesPlan(
  verification: Pick<VerificationResult, 'amount' | 'currency'>,
  plan: { price_amount: number | string; currency: string }
): boolean {
  if (verification.amount === undefined || verification.currency === undefined) return false;
  if (String(verification.currency).toUpperCase() !== String(plan.currency).toUpperCase()) return false;
  return Number(verification.amount) >= Number(plan.price_amount);
}
