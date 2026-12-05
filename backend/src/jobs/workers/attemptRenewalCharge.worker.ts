import { Job } from 'bullmq';
import { supabaseAdmin } from '../../config/supabase';
import { withRedisLock } from '../../lib/redisLock';
import { flutterwaveProvider } from '../../modules/billing/providers/flutterwave.provider';
import { paymentMatchesPlan } from '../../modules/billing/paymentChecks';
import { enqueue } from '../queues';
import { notify } from '../../modules/notifications/notifications.service';
import { buildPaymentFailedEmailHtml } from '../../modules/notifications/email.service';
import { env } from '../../config/env';
import { createLogger } from '../../config/logger';

const log = createLogger('renewal-charge-worker');

// FIX (HIGH-10): these are now ABSOLUTE days-since-the-first-failure
// (captured once, at the first failed attempt, and threaded through
// every subsequent retry's job payload as `firstFailedAt`), not
// compounding delays from the previous attempt. The old cumulative math
// (each delay computed from `Date.now()` at dispatch time, not from the
// original failure) landed retries around day 0, 1, 4, 11 despite this
// constant's own name implying day 1, 3, 7 — and final cancellation at
// ~day 11 happened AFTER entitlements.ts's 10-day PAST_DUE_GRACE_DAYS
// window had already silently downgraded the workspace to the free
// plan for about a day, even though dunning was still actively retrying.
// [1, 4, 8] below is chosen so the final attempt — and, on its failure,
// cancellation — lands at or before day 10, matching that grace window
// exactly. See entitlements.ts's PAST_DUE_GRACE_DAYS.
const DUNNING_SCHEDULE_DAYS = [1, 4, 8];

/** AUDIT FIX (BL-05): one provider reference per (subscription, period being renewed, dunning attempt). */
export function renewalTxRef(subscriptionId: string, periodEnd: string, attempt: number): string {
  return `dryrun-renewal-${subscriptionId}-${Math.floor(new Date(periodEnd).getTime() / 1000)}-${attempt}`;
}

/**
 * AUDIT FIX (BL-05, BL-08, BL-10):
 *  - Charges are keyed by a deterministic reference, and the provider is asked about that reference BEFORE
 *    any charge is made, so a retry after a crash/timeout finds the earlier charge instead of repeating it.
 *  - The lock is compare-and-delete with a heartbeat (lib/redisLock), so it cannot expire mid-charge or
 *    release someone else's lock; every provider call has a timeout.
 *  - An unknown outcome (timeout) throws so BullMQ retries, which then verifies by reference first.
 *  - The recorded provider_tx_ref is the very reference sent to the provider.
 *  - Dunning state (attempt, next attempt time) is written with the past_due transition, the next attempt is
 *    enqueued with a deterministic key, and sweepStalledDunning repairs a crash between the two.
 *  - A canceled subscription, or one already renewed by an earlier run, is never charged.
 */
export async function attemptRenewalChargeHandler(
  job: Job<{ subscriptionId: string; dunningAttempt?: number; firstFailedAt?: string }>
): Promise<void> {
  const attempt = job.data.dunningAttempt ?? 0;
  const lock = await withRedisLock(`renewal-lock:${job.data.subscriptionId}`, () => runRenewalAttempt(job.data.subscriptionId, attempt, job.data.firstFailedAt), {
    ttlSeconds: 60,
    heartbeatMs: 15_000,
  });
  if (!lock.acquired) {
    log.info({ subscriptionId: job.data.subscriptionId }, 'Renewal already in progress, skipping duplicate attempt');
  }
}

async function runRenewalAttempt(subscriptionId: string, attempt: number, firstFailedAtIn?: string): Promise<void> {
  const { data: sub, error: subError } = await supabaseAdmin()
    .from('subscriptions')
    .select('id, workspace_id, plan_id, pending_plan_id, status, canceled_at, current_period_end, dunning_started_at, plans!subscriptions_plan_id_fkey(price_amount, currency)')
    .eq('id', subscriptionId)
    .maybeSingle();
  if (subError) throw new Error(`loading subscription failed: ${subError.message}`);
  if (!sub) return;

  // Stale or duplicate job: only an active/past_due subscription whose period has ended is renewable.
  if (sub.status !== 'active' && sub.status !== 'past_due') return;
  if (sub.status === 'active' && new Date(sub.current_period_end).getTime() > Date.now()) return; // already renewed
  if (sub.canceled_at) {
    // Cancelled by the customer (possibly during dunning): honour it, never charge.
    await supabaseAdmin().from('subscriptions').update({ status: 'canceled', next_dunning_at: null }).eq('id', sub.id);
    return;
  }

  // A scheduled downgrade is billed (and applied) at this renewal.
  let plan = sub.plans as unknown as { price_amount: number; currency: string };
  if (sub.pending_plan_id) {
    const { data: pending, error: pendingError } = await supabaseAdmin().from('plans').select('price_amount, currency').eq('id', sub.pending_plan_id).maybeSingle();
    if (pendingError) throw new Error(`loading pending plan failed: ${pendingError.message}`);
    if (pending) plan = pending;
  }
  const txRef = renewalTxRef(sub.id, sub.current_period_end, attempt);

  // Who is being billed, and with which stored card.
  const { data: workspace } = await supabaseAdmin().from('workspaces').select('owner_user_id').eq('id', sub.workspace_id).single();
  const ownerUserId = workspace?.owner_user_id ?? null;
  const { data: ownerProfile } = ownerUserId
    ? await supabaseAdmin().from('users').select('email').eq('id', ownerUserId).maybeSingle()
    : { data: null as { email: string } | null };
  const { data: lastTx } = await supabaseAdmin()
    .from('payment_transactions')
    .select('card_token')
    .eq('subscription_id', sub.id)
    .eq('status', 'successful')
    .not('card_token', 'is', null)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  const cardToken = lastTx?.card_token;

  let result: Awaited<ReturnType<typeof flutterwaveProvider.chargeRenewal>> | null = null;
  if (cardToken && ownerProfile?.email) {
    // Crash/timeout recovery: has this exact reference already been charged?
    const existing = await flutterwaveProvider.verifyTransaction(txRef); // throws if the provider is unreachable -> retry
    if (existing.outcome === 'pending') throw new Error(`renewal ${txRef} is still pending at the provider`);
    if (existing.outcome === 'successful' || existing.outcome === 'failed') {
      result = existing;
    } else {
      result = await flutterwaveProvider.chargeRenewal(cardToken, plan.price_amount, plan.currency, ownerProfile.email, txRef);
      if (result.outcome === 'unknown' || result.outcome === 'pending') {
        throw new Error(`renewal ${txRef} outcome unknown — will verify by reference on retry`);
      }
    }
  }

  if (result?.success) {
    if (!paymentMatchesPlan(result, plan)) {
      log.error({ subscriptionId: sub.id, txRef, result }, 'ALERT: renewal payment does not match the plan price — not reconciling');
      await supabaseAdmin().from('audit_log').insert({
        workspace_id: sub.workspace_id,
        action: 'payment_amount_mismatch',
        target_type: 'subscription',
        target_id: sub.id,
        metadata: { txRef, amount: result.amount, currency: result.currency, planAmount: plan.price_amount, planCurrency: plan.currency },
      });
      throw new Error(`renewal ${txRef}: amount/currency mismatch`);
    }
    const periodEnd = new Date(sub.current_period_end);
    // Renewals extend from the end of the period just paid for (no drift, no gift of unused days), but
    // never into the past when an old past_due subscription is finally recovered.
    const base = periodEnd.getTime() > Date.now() ? periodEnd : new Date();
    base.setMonth(base.getMonth() + 1);

    const { error: rpcError } = await supabaseAdmin().rpc('reconcile_successful_payment', {
      p_subscription_id: sub.id,
      p_workspace_id: sub.workspace_id,
      p_provider_tx_ref: txRef,
      p_amount: result.amount,
      p_currency: result.currency,
      p_card_token: result.cardToken ?? cardToken,
      p_provider_tx_id: result.providerTxId ?? null,
      p_raw_payload: result,
      p_new_status: 'active',
      // The new period starts where the paid one ended (never in the past beyond it), so usage windows line up.
      p_new_period_start: periodEnd.getTime() > Date.now() ? periodEnd.toISOString() : new Date().toISOString(),
      p_new_period_end: base.toISOString(),
      p_clear_pending_tx_ref: false,
      p_audit_action: 'subscription_renewed',
      p_audit_actor_user_id: null,
      p_audit_metadata: { amount: result.amount, currency: result.currency, dunningAttempt: attempt, txRef },
      p_new_plan_id: sub.pending_plan_id ?? null,
    });
    if (rpcError) {
      log.error({ err: rpcError, subscriptionId: sub.id }, 'ALERT: renewal charge succeeded at the provider but failed to reconcile locally');
      throw rpcError; // the charge happened; retry re-verifies by reference and reconciles (the RPC is replay-safe)
    }
    await supabaseAdmin().from('subscriptions').update({ dunning_attempt: 0, dunning_started_at: null, next_dunning_at: null }).eq('id', sub.id);
    return;
  }

  // No tokenizable card / no owner email / the provider declined: past_due and continue the dunning schedule.
  const firstFailedAt = firstFailedAtIn ?? sub.dunning_started_at ?? new Date().toISOString();
  const nextAttemptDay = DUNNING_SCHEDULE_DAYS[attempt];

  if (nextAttemptDay) {
    const nextAt = new Date(Math.max(Date.now(), new Date(firstFailedAt).getTime() + nextAttemptDay * 24 * 60 * 60 * 1000));
    const { error } = await supabaseAdmin()
      .from('subscriptions')
      .update({ status: 'past_due', dunning_attempt: attempt + 1, dunning_started_at: firstFailedAt, next_dunning_at: nextAt.toISOString() })
      .eq('id', sub.id);
    if (error) throw new Error(`recording dunning state failed: ${error.message}`);
  } else {
    await supabaseAdmin().from('subscriptions').update({ status: 'canceled', canceled_at: new Date().toISOString(), next_dunning_at: null }).eq('id', sub.id);
    await supabaseAdmin().from('audit_log').insert({
      workspace_id: sub.workspace_id,
      action: 'subscription_canceled_dunning_exhausted',
      target_type: 'subscription',
      target_id: sub.id,
      metadata: {},
    });
  }

  if (ownerUserId) {
    // The dunning state above is already recorded and the next attempt must still be scheduled, so a failed
    // email is logged (it is deduplicated per attempt) rather than allowed to abort the chain.
    try {
      await notify({
        userId: ownerUserId,
        channel: 'email',
        type: 'payment_failed',
        title: "We couldn't process your DryRun renewal",
        body: 'Please update your payment method.',
        emailHtml: buildPaymentFailedEmailHtml(`${env.frontendUrl}/billing`),
        dedupeKey: `payment_failed:${sub.id}:${new Date(sub.current_period_end).getTime()}:${attempt}`,
      });
    } catch (err) {
      log.error({ err, subscriptionId: sub.id }, 'Payment-failed email could not be sent');
    }
  }

  if (nextAttemptDay) {
    await enqueueDunningAttempt(sub.id, sub.current_period_end, attempt + 1, firstFailedAt, new Date(Math.max(Date.now(), new Date(firstFailedAt).getTime() + nextAttemptDay * 24 * 60 * 60 * 1000)));
  }
}

/** Deterministic key per (subscription, period, attempt): enqueueing twice (worker + sweeper) yields one job. */
export async function enqueueDunningAttempt(subscriptionId: string, periodEnd: string, attempt: number, firstFailedAt: string, runAt: Date): Promise<void> {
  await enqueue(
    'billing',
    'attempt_renewal_charge',
    { subscriptionId, dunningAttempt: attempt, firstFailedAt },
    { delay: Math.max(0, runAt.getTime() - Date.now()), idempotencyKey: `renewal-dunning:${subscriptionId}:${Math.floor(new Date(periodEnd).getTime() / 1000)}:${attempt}` }
  );
}
