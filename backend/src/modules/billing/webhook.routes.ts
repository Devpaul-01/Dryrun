import { Router } from 'express';
import { createHash } from 'crypto';
import { asyncHandler } from '../../lib/asyncHandler';
import { webhookRateLimit } from '../../middleware/rateLimit';
import { supabaseAdmin } from '../../config/supabase';
import { flutterwaveProvider } from './providers/flutterwave.provider';
import { enqueue } from '../../jobs/queues';
import { createLogger } from '../../config/logger';

const log = createLogger('webhook-routes');
const router = Router();

export function webhookEventKey(body: any): string {
  const type = String(body?.event ?? 'unknown');
  const id = body?.data?.id;
  if (id !== undefined && id !== null && id !== '') return `${type}:${id}:${body?.data?.status ?? ''}`;
  return `${type}:sha256:${createHash('sha256').update(JSON.stringify(body ?? {})).digest('hex')}`;
}

/**
 * Full flow per architecture doc §14.3:
 *  1. verify signature — failures logged separately and spike-monitored
 *  2. log raw payload to webhook_events BEFORE any business logic
 *  3. respond 200 immediately, independent of downstream processing
 *  4. hand off to the billing queue for idempotent processing
 */
router.post(
  '/flutterwave',
  webhookRateLimit,
  asyncHandler(async (req, res) => {
    const signature = req.headers['verif-hash'] as string | undefined;
    const isValid = flutterwaveProvider.verifyWebhookSignature(JSON.stringify(req.body), signature);

    if (!isValid) {
      await supabaseAdmin().from('webhook_signature_failures').insert({
        source_ip: req.ip,
        raw_headers: req.headers as Record<string, unknown>,
      });
      await checkSignatureFailureSpike();
      log.warn({ ip: req.ip }, 'Webhook signature verification failed');
      res.status(401).json({ error: 'INVALID_SIGNATURE' });
      return;
    }

    // AUDIT FIX (BL-15): the dedupe key is the event type + transaction id + status, so a redelivery of the
    // same event is dropped but a later event about the same transaction (status change, refund) is not.
    // With no transaction id the key is a hash of the body, never a timestamp (which defeated dedupe).
    const providerEventId = webhookEventKey(req.body);

    const { data: eventRow, error } = await supabaseAdmin()
      .from('webhook_events')
      .insert({
        provider: 'flutterwave',
        provider_event_id: providerEventId,
        event_type: req.body?.event ?? 'unknown',
        payload: req.body,
        processed: false,
        signature_verified: true,
      })
      .select('id')
      .single();

    if (error) {
      // FIX (CRIT-4): this used to treat ANY insert error identically to a
      // duplicate-delivery unique-violation, including transient DB
      // failures — silently dropping a real, never-seen-before payment
      // webhook while telling Flutterwave "received", so it would never
      // retry. Postgres's unique_violation SQLSTATE is '23505' (matches
      // the pattern already used elsewhere in this codebase for the
      // identical class of problem — see badges.service.ts and
      // summarizeConversation.worker.ts); only that specific case is a
      // genuine duplicate. Anything else is a real failure that must
      // surface as one, so the provider retries the delivery instead of
      // the event being permanently lost.
      if (error.code === '23505') {
        log.info({ providerEventId }, 'Duplicate webhook delivery, ignoring');
        res.status(200).json({ received: true });
        return;
      }
      log.error({ error, providerEventId }, 'ALERT: failed to persist webhook event');
      res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Failed to record webhook event.' });
      return;
    }

    // AUDIT FIX (BL-03): enqueue is attempted before answering, with a key derived from the event, and a
    // failure no longer matters for correctness: the row stays unprocessed and sweepWebhookEvents re-drives it.
    try {
      await enqueue('billing', 'process_webhook_event', { webhookEventId: eventRow.id }, { idempotencyKey: `webhook-${eventRow.id}` });
      await supabaseAdmin().from('webhook_events').update({ last_enqueued_at: new Date().toISOString() }).eq('id', eventRow.id);
    } catch (err) {
      log.error({ err, eventId: eventRow.id }, 'ALERT: could not enqueue webhook event — the sweeper will retry it');
    }
    res.status(200).json({ received: true });
  })
);

async function checkSignatureFailureSpike(): Promise<void> {
  const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  const { count } = await supabaseAdmin()
    .from('webhook_signature_failures')
    .select('id', { count: 'exact', head: true })
    .gte('created_at', fiveMinutesAgo);

  if ((count ?? 0) > 10) {
    log.error({ count }, 'ALERT: webhook signature failure spike detected — possible spoofing attempt');
    // Wired to the single consolidated alert channel in production
    // (architecture doc §18) — a Slack/Discord webhook call would go here.
  }
}

export default router;
