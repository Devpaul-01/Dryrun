import { supabaseAdmin } from '../../config/supabase';
import { sendEmail } from './email.service';
import { sendPush } from './push.service';
import { createLogger } from '../../config/logger';

const log = createLogger('notifications-service');

interface NotifyInput {
  userId: string;
  channel: 'email' | 'push' | 'in_app';
  type: string;
  title: string;
  body: string;
  emailHtml?: string;
  data?: Record<string, unknown>;
  /**
   * Makes the notification idempotent per (user, key): a retried job re-uses the existing log row and never
   * delivers a second time once delivery has succeeded (JC-07). Callers derive it from the triggering entity
   * (session id, subscription period + attempt, ISO week, job id).
   */
  dedupeKey?: string;
}

/**
 * Every notification-worthy event gets a `notifications_log` row first — the in-app notification centre's data
 * source and the audit record.
 *
 * AUDIT FIX (JC-06/JC-07):
 *  - the log insert is CHECKED (a failure throws) and idempotent via `dedupeKey`;
 *  - an EMAIL that cannot be delivered throws, so the calling queue job retries (BullMQ backoff, dead-letter
 *    feed) instead of the email vanishing; the failure is also recorded on the log row;
 *  - PUSH stays best-effort: a failed push is logged and recorded but never fails the caller (a retry of the
 *    whole job for a "nice to have" push would be worse than skipping it). Dead tokens are cleaned by receipts.
 */
export async function notify(input: NotifyInput): Promise<void> {
  const row = {
    user_id: input.userId,
    channel: input.channel,
    type: input.type,
    payload: { title: input.title, body: input.body, ...input.data },
    dedupe_key: input.dedupeKey ?? null,
  };

  let logId: string | null = null;
  const { data: inserted, error: insertError } = await supabaseAdmin().from('notifications_log').insert(row).select('id').single();
  if (insertError) {
    if (insertError.code === '23505' && input.dedupeKey) {
      // Already logged by an earlier attempt: deliver again only if that attempt never succeeded.
      const { data: existing, error: lookupError } = await supabaseAdmin()
        .from('notifications_log')
        .select('id, delivered_at')
        .eq('user_id', input.userId)
        .eq('dedupe_key', input.dedupeKey)
        .single();
      if (lookupError || !existing) throw new Error(`notification lookup failed: ${lookupError?.message ?? 'not found'}`);
      if (existing.delivered_at) return;
      logId = existing.id;
    } else {
      throw new Error(`recording notification failed: ${insertError.message}`);
    }
  } else {
    logId = inserted?.id ?? null;
  }

  const markDelivery = async (patch: { delivered_at?: string; delivery_error?: string | null }) => {
    if (!logId) return;
    const { error } = await supabaseAdmin().from('notifications_log').update(patch).eq('id', logId);
    if (error) log.warn({ err: error, logId }, 'Failed to record notification delivery state');
  };

  if (input.channel === 'in_app') {
    await markDelivery({ delivered_at: new Date().toISOString() });
    return;
  }

  try {
    if (input.channel === 'email') {
      if (!input.emailHtml) {
        await markDelivery({ delivered_at: new Date().toISOString() }); // log-only email entry
        return;
      }
      const { data: user, error: userError } = await supabaseAdmin().from('users').select('email').eq('id', input.userId).maybeSingle();
      if (userError) throw new Error(`loading recipient failed: ${userError.message}`);
      if (!user?.email) {
        await markDelivery({ delivery_error: 'no email address on file' });
        return; // nothing to retry
      }
      await sendEmail({ to: user.email, subject: input.title, html: input.emailHtml });
    } else if (input.channel === 'push') {
      await sendPush(input.userId, input.title, input.body, { type: input.type, ...input.data });
    }
    await markDelivery({ delivered_at: new Date().toISOString(), delivery_error: null });
  } catch (err) {
    log.warn({ err, userId: input.userId, channel: input.channel }, 'Notification delivery failed');
    await markDelivery({ delivery_error: String((err as Error).message ?? err).slice(0, 500) });
    if (input.channel === 'email') throw err; // let the queue retry; push is best-effort
  }
}

export async function listNotifications(userId: string, limit = 50) {
  const { data, error } = await supabaseAdmin()
    .from('notifications_log')
    .select('*')
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .limit(Math.min(Math.max(limit, 1), 100));
  if (error) throw new Error(`listing notifications failed: ${error.message}`);
  return data ?? [];
}

export async function markRead(notificationId: string, userId: string) {
  await supabaseAdmin()
    .from('notifications_log')
    .update({ read_at: new Date().toISOString() })
    .eq('id', notificationId)
    .eq('user_id', userId);
}

export async function markAllRead(userId: string) {
  await supabaseAdmin()
    .from('notifications_log')
    .update({ read_at: new Date().toISOString() })
    .eq('user_id', userId)
    .is('read_at', null);
}
