import { Job } from 'bullmq';
import { supabaseAdmin } from '../../config/supabase';
import { flutterwaveProvider } from '../../modules/billing/providers/flutterwave.provider';
import { enqueue } from '../queues';
import { paymentMatchesPlan } from '../../modules/billing/paymentChecks';
import { createLogger } from '../../config/logger';

const log = createLogger('process-webhook-event-worker');

/**
 * SECURITY/INTEGRITY FIX — the most severe finding surfaced by this
 * review: this handler used to match "the most recent subscription row
 * across the ENTIRE flutterwave provider," with NO workspace filter and
 * NO tie to the actual transaction reference the webhook was about. In
 * any deployment with more than one workspace, a genuine successful-
 * payment webhook for workspace A could activate workspace B's pending
 * subscription instead (whichever happened to be most recently created,
 * regardless of which workspace the payment was actually for), and the
 * failure branch could send a "payment failed" email to the wrong
 * workspace's owner. This is a real cross-tenant billing-state
 * misattribution bug reachable by ordinary external payment-provider
 * traffic, not just an internal edge case.
 *
 * Fixed the same way as billing.service.ts's confirmCheckout: match by
 * the exact pending_tx_ref that initiateCheckout stored on the
 * subscription row at checkout-creation time, instead of guessing via
 * recency with no workspace scoping at all.
 */
export async function processWebhookEventHandler(job: Job<{ webhookEventId: string }>): Promise<void> {
  const { data: event, error: loadError } = await supabaseAdmin().from('webhook_events').select('*').eq('id', job.data.webhookEventId).maybeSingle();
  if (loadError) throw new Error(`loading webhook event failed: ${loadError.message}`);
  if (!event || event.processed || event.dead_lettered_at) return;

  const markProcessed = async (note?: string) => {
    const { error } = await supabaseAdmin()
      .from('webhook_events')
      .update({ processed: true, processed_at: new Date().toISOString(), last_error: note ?? null })
      .eq('id', event.id);
    if (error) throw new Error(`marking webhook event processed failed: ${error.message}`);
  };

  try {
    await processEvent(event, markProcessed);
  } catch (err) {
    // Keep the reason so a human (or the sweeper's dead-letter decision) can see why it is not done.
    await supabaseAdmin()
      .from('webhook_events')
      .update({ attempts: (event.attempts ?? 0) + 1, last_error: String((err as Error)?.message ?? err).slice(0, 500) })
      .eq('id', event.id);
    throw err;
  }
}

async function processEvent(event: any, markProcessed: (note?: string) => Promise<void>): Promise<void> {
  const payload = event.payload as any;
  const txRef = payload?.data?.tx_ref;
  if (!txRef) {
    log.warn({ eventId: event.id }, 'Webhook payload missing tx_ref — nothing to reconcile');
    await markProcessed('no tx_ref');
    return;
  }

  // Already recorded (checkout confirmation, renewal worker, or an earlier run of this event)?
  const { data: recorded, error: recordedError } = await supabaseAdmin().from('payment_transactions').select('id').eq('provider_tx_ref', txRef).maybeSingle();
  if (recordedError) throw new Error(`checking payment record failed: ${recordedError.message}`);
  if (recorded) {
    await markProcessed('already reconciled');
    return;
  }

  // Never trust the webhook payload alone as proof of a successful charge — re-verify against the provider.
  // AUDIT FIX (BL-04): if the provider cannot be reached this THROWS (BullMQ retries with backoff); it is
  // never reported as a failed payment.
  const verification = await flutterwaveProvider.verifyTransaction(txRef);
  if (verification.outcome === 'pending' || verification.outcome === 'not_found') {
    throw new Error(`transaction ${txRef} is ${verification.outcome} at the provider`);
  }

  const { data: subscription, error: subError } = await supabaseAdmin()
    .from('subscriptions')
    .select('id, workspace_id, plan_id, plans!subscriptions_plan_id_fkey(price_amount, currency)')
    .eq('provider', 'flutterwave')
    .eq('pending_tx_ref', txRef)
    .maybeSingle();
  if (subError) throw new Error(`loading subscription failed: ${subError.message}`);

  if (!verification.success) {
    // The provider says this payment definitively failed.
    if (subscription) await enqueue('notifications', 'send_payment_failed_email', { workspaceId: subscription.workspace_id });
    await markProcessed('payment failed at provider');
    return;
  }

  // AUDIT FIX (BL-04): a verified payment with no matching pending subscription is NOT "nothing to do".
  // The webhook can beat the subscription row's commit; retry, and if it never appears the sweeper
  // dead-letters the event for a human instead of silently dropping paid money.
  if (!subscription) throw new Error(`no pending subscription for paid transaction ${txRef} (yet)`);

  const plan = subscription.plans as unknown as { price_amount: number; currency: string };
  if (!paymentMatchesPlan(verification, plan)) {
    log.error({ eventId: event.id, txRef, verification }, 'ALERT: verified payment does not match the plan price — not activating');
    await supabaseAdmin().from('audit_log').insert({
      workspace_id: subscription.workspace_id,
      action: 'payment_amount_mismatch',
      target_type: 'subscription',
      target_id: subscription.id,
      metadata: { txRef, amount: verification.amount, currency: verification.currency, planAmount: plan.price_amount, planCurrency: plan.currency },
    });
    await supabaseAdmin().from('webhook_events').update({ dead_lettered_at: new Date().toISOString(), last_error: 'AMOUNT_MISMATCH' }).eq('id', event.id);
    return;
  }

  const periodEnd = new Date();
  periodEnd.setMonth(periodEnd.getMonth() + 1);

  // Atomic reconciliation via the same Postgres function confirmCheckout uses (migrations 0013/0018; replay-safe).
  const { error: rpcError } = await supabaseAdmin().rpc('reconcile_successful_payment', {
    p_subscription_id: subscription.id,
    p_workspace_id: subscription.workspace_id,
    p_provider_tx_ref: txRef,
    p_amount: verification.amount,
    p_currency: verification.currency,
    p_card_token: verification.cardToken ?? null,
    p_provider_tx_id: verification.providerTxId ?? null,
    p_raw_payload: payload,
    p_new_status: 'active',
    p_new_period_start: new Date().toISOString(),
    p_new_period_end: periodEnd.toISOString(),
    p_clear_pending_tx_ref: true,
    p_audit_action: 'webhook_payment_confirmed',
    p_audit_actor_user_id: null,
    p_audit_metadata: { txRef },
  });
  if (rpcError) {
    log.error({ err: rpcError, eventId: event.id, subscriptionId: subscription.id }, 'ALERT: webhook-verified payment failed to reconcile locally');
    throw rpcError; // do NOT mark processed; BullMQ retries
  }

  await markProcessed();
}
