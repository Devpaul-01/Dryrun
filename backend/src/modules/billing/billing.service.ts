import { supabaseAdmin } from '../../config/supabase';
import { ApiError } from '../../lib/apiError';
import { flutterwaveProvider } from './providers/flutterwave.provider';
import { PaymentProvider, ProviderUnavailableError } from './paymentProvider.interface';
import { paymentMatchesPlan } from './paymentChecks';
import { resolveEntitlementContext } from './entitlements';
import { env } from '../../config/env';
import { trackEvent } from '../analytics/analytics.service';
import { createLogger } from '../../config/logger';
import { getDisplaySubscription, getLiveSubscription } from './subscriptions.repo';

const log = createLogger('billing-service');

const providers: Record<string, PaymentProvider> = { flutterwave: flutterwaveProvider };
function getProvider(name = 'flutterwave'): PaymentProvider {
  return providers[name];
}

export async function listPlans() {
  const { data } = await supabaseAdmin().from('plans').select('*').eq('is_active', true).order('price_amount', { ascending: true });
  return data ?? [];
}

export async function getCurrentSubscription(workspaceId: string) {
  // AUDIT FIX (BL-01): never let a pending (`incomplete`) checkout row shadow
  // the live subscription — see subscriptions.repo.ts.
  return getDisplaySubscription(workspaceId);
}

export async function initiateCheckout(workspaceId: string, planKey: string, userEmail: string) {
  const { data: plan } = await supabaseAdmin().from('plans').select('*').eq('key', planKey).single();
  if (!plan) throw ApiError.notFound('Plan not found.');

  // AUDIT FIX (BL-02): never start a payment for a workspace that already has
  // an active subscription — the provider would charge and activation would
  // then fail on uq_subscriptions_one_active_per_workspace. Plan switches go
  // through changePlan(); a past_due workspace may check out again to recover
  // (the reconcile RPC retires its stale past_due row on activation).
  const live = await getLiveSubscription<{ status: string }>(workspaceId, 'status');
  if (live?.status === 'active') {
    throw ApiError.conflict('This workspace already has an active subscription. Use "change plan" instead.');
  }

  const provider = getProvider();
  const customer = await provider.createCustomer(userEmail, userEmail);
  let checkout;
  try {
    checkout = await provider.initiateCharge({
      customerRef: customer,
      amount: plan.price_amount,
      currency: plan.currency,
      planKey: plan.key,
      redirectUrl: `${env.frontendUrl}/billing/callback`,
    });
  } catch (err) {
    if (err instanceof ProviderUnavailableError) throw ApiError.serviceUnavailable('The payment provider is not reachable right now. Please try again shortly.');
    throw err;
  }

  // FIX (audit finding C2): pending_tx_ref is now set at insert time, using
  // the exact provider transaction reference initiateCharge() generated
  // (flutterwave.provider.ts's initiateCharge builds this as
  // `dryrun-${planKey}-${Date.now()}`). This is what lets confirmCheckout
  // below match a verified transaction back to the EXACT pending
  // subscription row it belongs to — see that function's own comment and
  // src/db/schema.sql's uq_subscriptions_pending_tx_ref partial unique index,
  // which already existed for this purpose but was never populated by this
  // insert until now.
  const { error: insertError } = await supabaseAdmin().from('subscriptions').insert({
    workspace_id: workspaceId,
    plan_id: plan.id,
    provider: provider.name,
    provider_customer_id: customer.providerCustomerId,
    status: 'incomplete',
    pending_tx_ref: checkout.provider_tx_ref,
  });
  if (insertError) {
    // AUDIT FIX (BL-02): without the pending row the payment could never be
    // matched back to a subscription, so don't hand the user a payment link.
    log.error({ err: insertError, workspaceId }, 'Failed to record pending checkout');
    throw ApiError.internal('Could not start checkout. Please try again.');
  }

  return checkout;
}

export type CheckoutStatus = { success: true; status: 'active' } | { success: false; status: 'pending' };

/** Read-only: where is this checkout, from our own records? Never calls the provider, never writes. */
export async function getCheckoutStatus(workspaceId: string, providerTxRef: string): Promise<CheckoutStatus> {
  const { data: recorded, error } = await supabaseAdmin()
    .from('payment_transactions')
    .select('id')
    .eq('workspace_id', workspaceId)
    .eq('provider_tx_ref', providerTxRef)
    .maybeSingle();
  if (error) throw ApiError.internal('Could not load the checkout status.');
  if (recorded) return { success: true, status: 'active' };

  const { data: pending } = await supabaseAdmin()
    .from('subscriptions')
    .select('id')
    .eq('workspace_id', workspaceId)
    .eq('pending_tx_ref', providerTxRef)
    .maybeSingle();
  if (!pending) throw ApiError.notFound('No checkout found for this workspace.');
  return { success: false, status: 'pending' };
}

/**
 * Verifies the transaction with the provider and activates the subscription (explicit POST).
 *
 * AUDIT FIX (BL-07, BL-04, BL-08): idempotent, with an honest answer for every case —
 *  - already activated (by the webhook, or an earlier call): success, not a 404;
 *  - the provider has not finished / does not know the payment yet: `pending` (the client keeps waiting);
 *  - the provider cannot be reached: 503 (retry), never "payment failed";
 *  - the provider says it failed: 400;
 *  - paid, but not the plan's price/currency: refused and flagged for review.
 */
export async function confirmCheckout(workspaceId: string, providerTxRef: string): Promise<CheckoutStatus> {
  const { data: recorded } = await supabaseAdmin()
    .from('payment_transactions')
    .select('id')
    .eq('workspace_id', workspaceId)
    .eq('provider_tx_ref', providerTxRef)
    .maybeSingle();
  if (recorded) return { success: true, status: 'active' };

  // Match the exact pending row set at checkout creation (FIX C2); workspace and status are extra guards.
  const { data: sub } = await supabaseAdmin()
    .from('subscriptions')
    .select('id, plan_id, plans!subscriptions_plan_id_fkey(price_amount, currency)')
    .eq('workspace_id', workspaceId)
    .eq('status', 'incomplete')
    .eq('pending_tx_ref', providerTxRef)
    .maybeSingle();
  if (!sub) throw ApiError.notFound('No pending checkout found for this workspace.');

  const provider = getProvider();
  let result;
  try {
    result = await provider.verifyTransaction(providerTxRef);
  } catch (err) {
    if (err instanceof ProviderUnavailableError) throw ApiError.serviceUnavailable('We could not reach the payment provider to verify this payment. Please try again shortly.');
    throw err;
  }
  if (result.outcome === 'pending' || result.outcome === 'not_found') return { success: false, status: 'pending' };
  if (!result.success) throw ApiError.badRequest('Payment was not successful.');

  const plan = sub.plans as unknown as { price_amount: number; currency: string };
  if (!paymentMatchesPlan(result, plan)) {
    log.error({ workspaceId, providerTxRef, result }, 'ALERT: verified payment does not match the plan price — not activating');
    await supabaseAdmin().from('audit_log').insert({
      workspace_id: workspaceId,
      action: 'payment_amount_mismatch',
      target_type: 'subscription',
      target_id: sub.id,
      metadata: { providerTxRef, amount: result.amount, currency: result.currency, planAmount: plan.price_amount, planCurrency: plan.currency },
    });
    throw ApiError.badRequest('The payment amount did not match the plan. Our team has been notified.');
  }

  const now = new Date();
  const periodEnd = new Date(now);
  periodEnd.setMonth(periodEnd.getMonth() + 1);

  // Atomic activation + payment record + audit entry (migrations 0013/0018; replay-safe).
  const { error: rpcError } = await supabaseAdmin().rpc('reconcile_successful_payment', {
    p_subscription_id: sub.id,
    p_workspace_id: workspaceId,
    p_provider_tx_ref: providerTxRef,
    p_amount: result.amount,
    p_currency: result.currency,
    p_card_token: result.cardToken ?? null,
    p_provider_tx_id: result.providerTxId ?? null,
    p_raw_payload: result,
    p_new_status: 'active',
    p_new_period_start: now.toISOString(),
    p_new_period_end: periodEnd.toISOString(),
    p_clear_pending_tx_ref: true,
    p_audit_action: 'subscription_activated',
    p_audit_actor_user_id: null,
    p_audit_metadata: { providerTxRef },
  });
  if (rpcError) {
    log.error({ err: rpcError, workspaceId, subscriptionId: sub.id }, 'ALERT: payment verified by provider but failed to reconcile locally');
    throw ApiError.internal('Payment was verified but activation failed. Please contact support.');
  }

  await trackEvent('subscription_started', { workspaceId }, { planId: sub.plan_id });
  return { success: true, status: 'active' };
}

export async function cancelSubscription(workspaceId: string) {
  const sub = await getLiveSubscription<Record<string, any>>(workspaceId);
  if (!sub) throw ApiError.notFound('No active subscription found.');

  // Already pending cancellation: a repeat request is a no-op (and must not be attributed to whoever
  // asked last, e.g. account deletion, which would later "restore" a cancellation the user chose).
  if (sub.canceled_at) {
    return { effective_at: sub.current_period_end, subscription_id: undefined as string | undefined };
  }

  // Effective at period end — never immediate, to avoid "I paid for the
  // month, why did access end today" support load.
  const { error: cancelError } = await supabaseAdmin()
    .from('subscriptions')
    .update({ canceled_at: new Date().toISOString() })
    .eq('id', sub.id)
    .eq('workspace_id', workspaceId);
  if (cancelError) throw ApiError.internal('Failed to cancel the subscription.');

  await trackEvent('subscription_canceled', { workspaceId }, {});
  return { effective_at: sub.current_period_end, subscription_id: sub.id as string | undefined };
}

/**
 * FIX (MED-1): no way previously existed to undo a cancellation before
 * the period actually ends — cancelSubscription() sets canceled_at but
 * leaves status 'active' by design (see that function's own comment), so
 * undoing it is simply clearing canceled_at back to null on the same
 * row. 400s if there's no active, pending-cancellation subscription to
 * reactivate, rather than silently no-op'ing.
 */
export async function reactivateSubscription(workspaceId: string) {
  const sub = await getLiveSubscription<Record<string, any>>(workspaceId);
  if (!sub || sub.status !== 'active' || !sub.canceled_at) {
    throw ApiError.badRequest('There is no pending cancellation to undo.');
  }

  await supabaseAdmin().from('subscriptions').update({ canceled_at: null }).eq('id', sub.id).eq('workspace_id', workspaceId);
  await trackEvent('subscription_reactivated', { workspaceId }, {});
  return { success: true };
}

/**
 * FIX (CRIT-2 / MED-2): the only previously-existing way to "change
 * plans" was calling POST /billing/checkout again, which always creates
 * a brand-new subscription row — if a workspace already had an active
 * subscription, this could leave two simultaneously-'active' rows for
 * the same workspace (the old one never canceled or superseded), each
 * independently eligible to be picked up and charged by
 * checkRenewalsDue(). This updates plan_id on the EXISTING active row
 * in place instead: no proration, no new subscription row, no risk of
 * the double-active-row state src/db/migrations/0014's unique index now
 * also guards against at the database level. current_period_end is left
 * untouched — the new plan's entitlements take effect immediately (see
 * entitlements.ts's resolveEffectivePlan, which reads plan_id fresh),
 * while the new price only applies starting at the next renewal charge.
 */
export type ChangePlanResult =
  | { success: true; effective: 'immediate'; charged_amount: number }
  | { success: true; effective: 'period_end'; effective_at: string | null }
  | { success: true; effective: 'cleared' };

/**
 * AUDIT FIX (BL-13) — policy:
 *  - upgrade (higher price): the prorated difference for the rest of the period is charged to the saved
 *    card first; only if that succeeds does the plan switch, in the same transaction that records the
 *    payment. Idempotent per (subscription, target plan, period) via a deterministic provider reference.
 *  - downgrade (lower price): recorded as pending and applied by the renewal that charges the lower price;
 *    the customer keeps what they paid for until then.
 *  - same price: switches immediately. Choosing the current plan again clears a pending downgrade.
 */
export async function changePlan(workspaceId: string, planKey: string, actorUserId: string): Promise<ChangePlanResult> {
  const sub = await getLiveSubscription<Record<string, any>>(workspaceId);
  if (!sub || sub.status !== 'active') {
    throw ApiError.badRequest('This workspace has no active subscription to change. Use checkout to start one.');
  }

  const { data: plan } = await supabaseAdmin().from('plans').select('*').eq('key', planKey).eq('is_active', true).single();
  if (!plan) throw ApiError.notFound('Plan not found.');

  if (plan.id === sub.plan_id) {
    if (sub.pending_plan_id) {
      const { error } = await supabaseAdmin().from('subscriptions').update({ pending_plan_id: null }).eq('id', sub.id).eq('workspace_id', workspaceId);
      if (error) throw ApiError.internal('Failed to change plan.');
      return { success: true, effective: 'cleared' };
    }
    throw ApiError.badRequest('This workspace is already on this plan.');
  }

  const { data: current } = await supabaseAdmin().from('plans').select('price_amount, currency').eq('id', sub.plan_id).single();
  if (!current) throw ApiError.internal('Failed to change plan.');
  if (String(current.currency).toUpperCase() !== String(plan.currency).toUpperCase()) {
    throw ApiError.badRequest('Plans in a different currency cannot be switched in place. Please contact support.');
  }
  const oldPrice = Number(current.price_amount);
  const newPrice = Number(plan.price_amount);

  const audit = (action: string, metadata: Record<string, unknown>) =>
    supabaseAdmin().from('audit_log').insert({
      actor_user_id: actorUserId,
      workspace_id: workspaceId,
      action,
      target_type: 'subscription',
      target_id: sub.id,
      metadata: { fromPlanId: sub.plan_id, toPlanId: plan.id, toPlanKey: planKey, ...metadata },
    });

  // Downgrade: applies at the next renewal.
  if (newPrice < oldPrice) {
    const { error } = await supabaseAdmin().from('subscriptions').update({ pending_plan_id: plan.id }).eq('id', sub.id).eq('workspace_id', workspaceId);
    if (error) throw ApiError.internal('Failed to change plan.');
    await audit('plan_downgrade_scheduled', { effectiveAt: sub.current_period_end });
    await trackEvent('subscription_plan_change_scheduled', { workspaceId }, { toPlan: planKey });
    return { success: true, effective: 'period_end', effective_at: sub.current_period_end ?? null };
  }

  // Same price: nothing to charge.
  let charged = 0;
  let txRef: string | null = null;
  let verification: Awaited<ReturnType<PaymentProvider['verifyTransaction']>> | null = null;

  if (newPrice > oldPrice) {
    const periodEnd = new Date(sub.current_period_end).getTime();
    const periodStart = sub.current_period_start ? new Date(sub.current_period_start).getTime() : periodEnd - 30 * 86400_000;
    const fraction = Math.min(1, Math.max(0, (periodEnd - Date.now()) / Math.max(1, periodEnd - periodStart)));
    charged = Math.round((newPrice - oldPrice) * fraction * 100) / 100;

    if (charged > 0) {
      const { data: lastTx } = await supabaseAdmin()
        .from('payment_transactions')
        .select('card_token')
        .eq('subscription_id', sub.id)
        .eq('workspace_id', workspaceId)
        .eq('status', 'successful')
        .not('card_token', 'is', null)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      const { data: workspace } = await supabaseAdmin().from('workspaces').select('owner_user_id').eq('id', workspaceId).single();
      const { data: owner } = workspace?.owner_user_id
        ? await supabaseAdmin().from('users').select('email').eq('id', workspace.owner_user_id).maybeSingle()
        : { data: null as { email: string } | null };
      if (!lastTx?.card_token || !owner?.email) {
        throw ApiError.badRequest('Upgrading needs a saved card on this subscription. Please contact support to upgrade.');
      }

      txRef = `dryrun-upgrade-${sub.id}-${plan.id}-${Math.floor(periodEnd / 1000)}`;
      const provider = getProvider();
      try {
        // Verify-by-reference first: a retry after a timeout finds the earlier charge instead of repeating it.
        const existing = await provider.verifyTransaction(txRef);
        if (existing.outcome === 'successful' || existing.outcome === 'failed' || existing.outcome === 'pending') {
          verification = existing;
        } else {
          verification = await provider.chargeRenewal(lastTx.card_token, charged, plan.currency, owner.email, txRef);
        }
      } catch (err) {
        if (err instanceof ProviderUnavailableError) throw ApiError.serviceUnavailable('The payment provider is not reachable right now. Please try again shortly.');
        throw err;
      }
      if (verification.outcome === 'pending' || verification.outcome === 'unknown') {
        throw ApiError.conflict('Your upgrade payment is still being processed. Please try again in a minute — you will not be charged twice.');
      }
      if (!verification.success) {
        throw new ApiError(402, 'PAYMENT_FAILED', 'We could not charge your card for the upgrade, so your plan was not changed.');
      }
      if (!paymentMatchesPlan(verification, { price_amount: charged, currency: plan.currency })) {
        log.error({ workspaceId, txRef, verification }, 'ALERT: upgrade payment does not match the prorated amount');
        throw ApiError.internal('The upgrade payment did not match the expected amount. Our team has been notified.');
      }
    }
  }

  // Charge (if any) and the plan switch are recorded atomically; a replay is a no-op.
  if (txRef && verification) {
    const { error } = await supabaseAdmin().rpc('reconcile_successful_payment', {
      p_subscription_id: sub.id,
      p_workspace_id: workspaceId,
      p_provider_tx_ref: txRef,
      p_amount: verification.amount,
      p_currency: verification.currency,
      p_card_token: verification.cardToken ?? null,
      p_provider_tx_id: verification.providerTxId ?? null,
      p_raw_payload: verification,
      p_new_status: 'active',
      p_new_period_start: null,
      p_new_period_end: null,
      p_clear_pending_tx_ref: false,
      p_audit_action: 'plan_upgraded',
      p_audit_actor_user_id: actorUserId,
      p_audit_metadata: { fromPlanId: sub.plan_id, toPlanId: plan.id, toPlanKey: planKey, charged },
      p_new_plan_id: plan.id,
    });
    if (error) {
      log.error({ err: error, workspaceId, txRef }, 'ALERT: upgrade charged but the plan switch could not be recorded');
      throw ApiError.internal('Your card was charged but the plan switch failed. Retrying is safe (you will not be charged again).');
    }
  } else {
    const { error } = await supabaseAdmin().from('subscriptions').update({ plan_id: plan.id, pending_plan_id: null }).eq('id', sub.id).eq('workspace_id', workspaceId);
    if (error) throw ApiError.internal('Failed to change plan.');
    await audit('plan_changed', { charged: 0 });
  }
  await trackEvent('subscription_plan_changed', { workspaceId }, { toPlan: planKey });

  return { success: true, effective: 'immediate', charged_amount: charged };
}

/**
 * FIX (HIGH-4): provider.refund() was implemented on the payment-provider
 * interface and by the Flutterwave provider, but nothing in the
 * application ever called it — no admin action, no way to record a
 * refund happening. Scoped narrowly: refunds the subscription's most
 * recent successful payment and cancels the subscription outright
 * (status: 'canceled') rather than leaving it 'active' against a
 * refunded charge. This does NOT yet handle Flutterwave-initiated
 * disputes/chargebacks arriving via webhook — that needs Flutterwave's
 * exact dispute/chargeback event-type name before it can be wired up
 * automatically (open question, see BACKEND_READINESS_OVERVIEW.md) —
 * this endpoint covers the admin/support-initiated case in the meantime.
 */
export async function refundSubscriptionPayment(subscriptionId: string, paymentTransactionId: string, actorUserId: string) {
  const { data: sub } = await supabaseAdmin().from('subscriptions').select('id, workspace_id').eq('id', subscriptionId).maybeSingle();
  if (!sub) throw ApiError.notFound('Subscription not found.');

  // AUDIT FIX (BL-09): the admin names the payment to refund (no "latest successful" guess that could pick
  // an older month on a repeat call), and it is claimed with a row lock before any money moves.
  const { data: claim, error: claimError } = await supabaseAdmin().rpc('claim_refund', {
    p_payment_id: paymentTransactionId,
    p_subscription_id: subscriptionId,
  });
  if (claimError) {
    const msg = String(claimError.message);
    if (msg.includes('REFUND_PAYMENT_NOT_FOUND')) throw ApiError.notFound('Payment not found for this subscription.');
    if (msg.includes('REFUND_NOT_ALLOWED')) throw ApiError.conflict('This payment is not refundable (already refunded, or a refund is in progress).');
    if (msg.includes('REFUND_NOT_TRACKED')) {
      throw ApiError.badRequest('This payment predates refund tracking and cannot be refunded automatically. Please refund it directly with the payment provider.');
    }
    throw ApiError.internal('Could not start the refund.');
  }
  const providerTxId = (claim as { provider_tx_id: string }).provider_tx_id;

  const result = await getProvider().refund(providerTxId);
  if (!result.success) {
    if (result.unknown) {
      // The provider may have refunded. Leave it 'refunding' (blocks a second refund) for a human to reconcile.
      log.error({ paymentTransactionId, providerTxId }, 'ALERT: refund outcome unknown — payment left in "refunding"; reconcile with the provider');
      throw ApiError.serviceUnavailable('The refund result is unknown. Do not retry; check the payment with the provider.');
    }
    await supabaseAdmin().rpc('release_refund', { p_payment_id: paymentTransactionId });
    throw ApiError.internal('Refund failed at the payment provider.');
  }

  const { error: completeError } = await supabaseAdmin().rpc('complete_refund', {
    p_payment_id: paymentTransactionId,
    p_subscription_id: subscriptionId,
    p_actor: actorUserId,
  });
  if (completeError) {
    log.error({ err: completeError, paymentTransactionId }, 'ALERT: refund succeeded at the provider but failed to record locally — payment left in "refunding"');
    throw ApiError.internal('The refund was issued but could not be recorded. Our team has been notified.');
  }
  return { success: true };
}

export async function getUsage(workspaceId: string) {
  // AUDIT FIX (BL-11): same window the limit is enforced in (billing period / UTC month), counting only real sessions.
  const { periodStart } = await resolveEntitlementContext(workspaceId);

  const [{ count: sessions }, { count: personas }, { count: playbooks }] = await Promise.all([
    supabaseAdmin().from('practice_sessions').select('id', { count: 'exact', head: true }).eq('workspace_id', workspaceId).in('status', ['active', 'completed']).gte('created_at', periodStart.toISOString()),
    supabaseAdmin().from('personas').select('id', { count: 'exact', head: true }).eq('workspace_id', workspaceId).gte('created_at', periodStart.toISOString()).not('source_type', 'eq', 'generated'),
    supabaseAdmin().from('playbooks').select('id', { count: 'exact', head: true }).eq('workspace_id', workspaceId),
  ]);

  const subscription = await getCurrentSubscription(workspaceId);
  return {
    sessions_this_period: sessions ?? 0,
    personas_from_document_this_period: personas ?? 0,
    playbooks_total: playbooks ?? 0,
    plan: subscription?.plans ?? null,
  };
}

// FIX (audit finding H3): listInvoices() used to live here as a plain,
// fully-unbounded query, inconsistent with this codebase's established
// convention of doing cursor pagination at the ROUTE layer (see
// session.routes.ts's GET /, notifications.routes.ts's GET /,
// playbook.routes.ts's GET /playbooks — every other fetchCursorPage call
// site is a route handler, not a service function). Moved to
// billing.routes.ts's GET /invoices directly rather than kept here, so
// this module doesn't become the one place that breaks that layering.
