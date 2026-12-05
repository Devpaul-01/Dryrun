import { env } from '../config/env';
import { createLogger } from '../config/logger';

const log = createLogger('realtime');
const PUBLISH_TIMEOUT_MS = 3000;

/**
 * Channel naming convention, consistent across the codebase (architecture
 * doc: "Real-Time Architecture" §, jobs/workers/*):
 *   session:{sessionId}   — debrief/scoring completion status
 *   persona:{personaId}   — persona-from-source ingestion status
 *
 * This uses Supabase Realtime's broadcast API (not postgres_changes) —
 * broadcast is the right tool for ephemeral status-transition events that
 * don't need a client to have row-level select access to see them (e.g., a
 * persona still mid-synthesis, before it's a fully valid row a client
 * would normally be allowed to read).
 */
export async function publishStatus(
  channel: 'session' | 'persona',
  entityId: string,
  event: string,
  payload: Record<string, unknown>
): Promise<void> {
  // AUDIT FIX (PF-10): this used to allocate a realtime channel object (socket subscription) for every
  // event and unsubscribe afterwards, which is a leak/connection-churn risk at job throughput. A stateless
  // call to Realtime's HTTP broadcast endpoint needs no channel at all. Publishing stays best-effort: the
  // client's polling fallback covers a miss, and a realtime problem must never fail the job.
  // Set REALTIME_PRIVATE_CHANNELS=true once clients subscribe with { config: { private: true } } (see
  // migration 0011) so the broadcast authorization policy is the thing that gates delivery.
  const topic = `${channel}:${entityId}`;
  try {
    const response = await fetch(`${env.supabase.url()}/realtime/v1/api/broadcast`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        apikey: env.supabase.serviceRoleKey(),
        authorization: `Bearer ${env.supabase.serviceRoleKey()}`,
      },
      body: JSON.stringify({ messages: [{ topic, event, payload, private: process.env.REALTIME_PRIVATE_CHANNELS === 'true' }] }),
      signal: AbortSignal.timeout(PUBLISH_TIMEOUT_MS),
    });
    if (!response.ok) {
      log.warn({ channel, entityId, event, status: response.status }, 'Realtime broadcast was rejected');
    }
  } catch (err) {
    log.warn({ err, channel, entityId, event }, 'Failed to publish realtime status update');
  }
}
