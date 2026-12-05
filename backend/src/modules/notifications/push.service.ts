import { Expo, ExpoPushMessage } from 'expo-server-sdk';
import { env } from '../../config/env';
import { supabaseAdmin } from '../../config/supabase';
import { createLogger } from '../../config/logger';

const log = createLogger('push-service');
const expo = new Expo({ accessToken: env.expoAccessToken || undefined });

export async function registerPushToken(userId: string, token: string): Promise<void> {
  if (!Expo.isExpoPushToken(token)) {
    log.warn({ userId }, 'Attempted to register an invalid Expo push token');
    return;
  }
  // AUDIT FIX (JC-07): a token identifies one device install, so it belongs to ONE user — the latest registrant.
  // The unique index on `token` (migration 0032) makes this upsert move it from a previous account atomically,
  // so user A's pushes no longer appear on a device where user B has since signed in.
  const { error } = await supabaseAdmin()
    .from('push_tokens')
    .upsert({ user_id: userId, token, updated_at: new Date().toISOString() }, { onConflict: 'token' });
  if (error) throw new Error(`registering push token failed: ${error.message}`);
}

/**
 * FIX (found during the backend-takeover mobile-readiness review): until
 * now, a push token was only ever removed reactively, when Expo itself
 * reported DeviceNotRegistered — never proactively on logout. Since
 * push_tokens is unique on (user_id, token) rather than on token alone,
 * an Expo push token (tied to one physical device + app install, not one
 * user) that a second account registers on the same device doesn't
 * replace the first account's row — both rows persist, so both users
 * would keep receiving each other's push notifications indefinitely on a
 * shared or handed-down device. Called from auth.routes.ts's /logout
 * (the client's own currently-held token, if it sends one) and
 * /logout-all (every token this user has ever registered, since every
 * session is being revoked there).
 */
export async function deregisterPushToken(userId: string, token: string): Promise<void> {
  await supabaseAdmin().from('push_tokens').delete().eq('user_id', userId).eq('token', token);
}

export async function deregisterAllPushTokens(userId: string): Promise<void> {
  await supabaseAdmin().from('push_tokens').delete().eq('user_id', userId);
}

/**
 * Sends a push to every registered token for a user.
 *
 * AUDIT FIX (JC-07): Expo reports delivery in two stages. The immediate TICKET only says "accepted"; whether
 * the device token is dead is only known from the RECEIPT, available ~15 minutes later. Tickets that were
 * accepted are stored in push_receipts_pending and resolved by checkPushReceipts() (scheduled), which removes
 * tokens Expo reports as DeviceNotRegistered. Tickets already rejected with that error are removed at once.
 */
export async function sendPush(userId: string, title: string, body: string, data: Record<string, unknown> = {}): Promise<void> {
  const { data: tokens, error } = await supabaseAdmin().from('push_tokens').select('token').eq('user_id', userId);
  if (error) throw new Error(`loading push tokens failed: ${error.message}`);
  if (!tokens || tokens.length === 0) return;

  const messages: ExpoPushMessage[] = tokens
    .filter((t) => Expo.isExpoPushToken(t.token))
    .map((t) => ({ to: t.token, sound: 'default', title, body, data }));

  const chunks = expo.chunkPushNotifications(messages);
  for (const chunk of chunks) {
    try {
      const tickets = await expo.sendPushNotificationsAsync(chunk);
      const pending: { ticket_id: string; token: string }[] = [];
      for (let i = 0; i < tickets.length; i++) {
        const ticket = tickets[i] as any;
        if (ticket.status === 'ok' && ticket.id) {
          pending.push({ ticket_id: ticket.id, token: chunk[i].to as string });
        } else if (ticket.status === 'error' && ticket.details?.error === 'DeviceNotRegistered') {
          await supabaseAdmin().from('push_tokens').delete().eq('token', chunk[i].to as string);
        }
      }
      if (pending.length > 0) {
        const { error: pendingError } = await supabaseAdmin().from('push_receipts_pending').upsert(pending, { onConflict: 'ticket_id' });
        if (pendingError) log.warn({ err: pendingError }, 'Failed to store push tickets for receipt checking');
      }
    } catch (err) {
      log.warn({ err }, 'Failed to send push notification chunk');
    }
  }
}

const RECEIPT_MIN_AGE_MS = 15 * 60 * 1000;
const RECEIPT_MAX_AGE_MS = 24 * 60 * 60 * 1000; // Expo keeps receipts ~24h
const RECEIPT_BATCH = 300;

/** Resolves stored push tickets into receipts; removes dead tokens. Returns counts for observability. */
export async function checkPushReceipts(now = new Date()): Promise<{ checked: number; removedTokens: number; expired: number }> {
  const result = { checked: 0, removedTokens: 0, expired: 0 };

  // Tickets older than Expo's receipt retention can never resolve; drop them.
  const { data: expired, error: expiredError } = await supabaseAdmin()
    .from('push_receipts_pending')
    .delete()
    .lt('created_at', new Date(now.getTime() - RECEIPT_MAX_AGE_MS).toISOString())
    .select('ticket_id');
  if (expiredError) throw new Error(`pruning expired push tickets failed: ${expiredError.message}`);
  result.expired = expired?.length ?? 0;

  const { data: due, error } = await supabaseAdmin()
    .from('push_receipts_pending')
    .select('ticket_id, token')
    .lte('created_at', new Date(now.getTime() - RECEIPT_MIN_AGE_MS).toISOString())
    .order('created_at', { ascending: true })
    .limit(RECEIPT_BATCH);
  if (error) throw new Error(`loading pending push tickets failed: ${error.message}`);
  if (!due || due.length === 0) return result;

  const tokenByTicket = new Map(due.map((d) => [d.ticket_id as string, d.token as string]));
  const resolved: string[] = [];
  for (const ids of expo.chunkPushNotificationReceiptIds(due.map((d) => d.ticket_id as string))) {
    const receipts = await expo.getPushNotificationReceiptsAsync(ids); // throws on transport failure -> job retries
    for (const [ticketId, receipt] of Object.entries(receipts) as [string, any][]) {
      resolved.push(ticketId);
      result.checked++;
      if (receipt.status === 'error' && receipt.details?.error === 'DeviceNotRegistered') {
        const token = tokenByTicket.get(ticketId);
        if (token) {
          await supabaseAdmin().from('push_tokens').delete().eq('token', token);
          result.removedTokens++;
        }
      } else if (receipt.status === 'error') {
        log.warn({ ticketId, error: receipt.details?.error, message: receipt.message }, 'Push receipt reported an error');
      }
    }
  }
  if (resolved.length > 0) {
    const { error: deleteError } = await supabaseAdmin().from('push_receipts_pending').delete().in('ticket_id', resolved);
    if (deleteError) throw new Error(`clearing resolved push tickets failed: ${deleteError.message}`);
  }
  return result;
}
