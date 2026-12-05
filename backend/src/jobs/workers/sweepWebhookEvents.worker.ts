import { supabaseAdmin } from '../../config/supabase';
import { enqueue } from '../queues';
import { createLogger } from '../../config/logger';

const log = createLogger('sweep-webhook-events-worker');
const STALE_AFTER_MS = 2 * 60_000; // give the normal path time first
const REENQUEUE_EVERY_MS = 5 * 60_000;
const GIVE_UP_AFTER_MS = 24 * 60 * 60_000;
const PAGE = 200;

/**
 * AUDIT FIX (BL-03, BL-04): re-drives webhook events that were persisted but never finished — the enqueue
 * failed, the process died between the 200 and the enqueue, or every retry was exhausted while the cause
 * (provider outage, subscription not committed yet) was still transient. Re-adding uses a key that changes
 * every few minutes, so it is not swallowed by the finished/failed job with the original key; processing
 * itself is replay-safe. After 24 h an event is dead-lettered (flagged, loudly) for a human instead of
 * looping forever.
 */
export async function sweepWebhookEventsHandler(): Promise<void> {
  const now = Date.now();
  const window = Math.floor(now / REENQUEUE_EVERY_MS);
  let after: string | null = null;
  let requeued = 0;
  let deadLettered = 0;

  for (;;) {
    let q = supabaseAdmin()
      .from('webhook_events')
      .select('id, received_at, last_error')
      .eq('processed', false)
      .is('dead_lettered_at', null)
      .lt('received_at', new Date(now - STALE_AFTER_MS).toISOString())
      .order('id', { ascending: true })
      .limit(PAGE);
    if (after) q = q.gt('id', after);
    const { data, error } = await q;
    if (error) throw new Error(`sweeping webhook events failed: ${error.message}`);
    const rows = data ?? [];

    for (const ev of rows) {
      if (now - new Date(ev.received_at).getTime() > GIVE_UP_AFTER_MS) {
        const { error: dlError } = await supabaseAdmin()
          .from('webhook_events')
          .update({ dead_lettered_at: new Date().toISOString() })
          .eq('id', ev.id);
        if (dlError) throw new Error(`dead-lettering webhook event failed: ${dlError.message}`);
        log.error({ eventId: ev.id, lastError: ev.last_error }, 'ALERT: webhook event could not be processed within 24h — needs human review');
        deadLettered++;
        continue;
      }
      await enqueue('billing', 'process_webhook_event', { webhookEventId: ev.id }, { idempotencyKey: `webhook-${ev.id}-w${window}` });
      await supabaseAdmin().from('webhook_events').update({ last_enqueued_at: new Date().toISOString() }).eq('id', ev.id);
      requeued++;
    }

    if (rows.length < PAGE) break;
    after = rows[rows.length - 1].id;
  }

  if (requeued || deadLettered) log.warn({ requeued, deadLettered }, 'Swept unprocessed webhook events');
}
