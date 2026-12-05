import { httpClient } from '@/api/httpClient';
import type { CursorPage, Invoice, Plan, Subscription, Usage } from '@/types/api';

// Verified against backend billing.routes.ts. Subscription/checkout/cancel/change/invoices are owner|admin
// (cancel is owner-only); plans and usage are open to any member.

export function listPlans() {
  return httpClient.get<{ plans: Plan[] }>('/billing/plans').then((res) => res.data.plans);
}

export function getSubscription() {
  return httpClient.get<{ subscription: Subscription | null }>('/billing/subscription').then((res) => res.data.subscription);
}

export function getUsage() {
  return httpClient.get<{ usage: Usage }>('/billing/usage').then((res) => res.data.usage);
}

/** Creates an `incomplete` subscription row and returns the provider's hosted checkout page. */
export function startCheckout(planKey: string) {
  return httpClient
    .post<{ checkout_url: string; provider_tx_ref: string }>('/billing/checkout', { plan_key: planKey })
    .then((res) => res.data);
}

/**
 * Verifies the transaction with the provider and activates the subscription. Idempotent: 200 `active`
 * (including "already activated by the webhook"), 202 `pending` while the provider has not finished
 * (keep polling), 400 when the payment definitively failed, 503 when the provider could not be reached.
 */
export function confirmCheckout(txRef: string) {
  return httpClient
    .post<{ success: boolean; status: 'active' | 'pending' }>(`/billing/checkout/${encodeURIComponent(txRef)}/confirm`)
    .then((res) => res.data);
}

export type ChangePlanResult =
  | { success: true; effective: 'immediate'; charged_amount: number }
  | { success: true; effective: 'period_end'; effective_at: string | null }
  | { success: true; effective: 'cleared' };

export function changePlan(planKey: string) {
  return httpClient.post<ChangePlanResult>('/billing/change-plan', { plan_key: planKey }).then((res) => res.data);
}

export function cancelSubscription() {
  return httpClient.post<{ effective_at: string | null }>('/billing/cancel').then((res) => res.data);
}

export function reactivateSubscription() {
  return httpClient.post<{ success: boolean }>('/billing/reactivate').then((res) => res.data);
}

export function listInvoices(cursor?: string) {
  return httpClient
    .get<CursorPage<Invoice>>('/billing/invoices', { params: cursor ? { cursor } : undefined })
    .then((res) => res.data);
}
