import { supabaseAdmin } from '../../config/supabase';
import { createLogger } from '../../config/logger';
import { enqueueSessionCompletionJobs } from '../../modules/practice/session.service';

const log = createLogger('sweep-missing-debriefs');

/**
 * AUDIT FIX (PS-05): ending a session flips it to `completed` first and enqueues the
 * debrief/scoring jobs second. If the queue was unavailable at that moment the session
 * stays completed with no debrief forever. This job (every 15 minutes) finds completed
 * sessions from the last 24h that are older than 10 minutes and still have no debrief,
 * and re-enqueues their jobs. The jobs carry per-session idempotency keys, so a session
 * whose jobs are merely slow is not duplicated.
 */
export async function sweepMissingDebriefsHandler(): Promise<void> {
  const { data, error } = await supabaseAdmin().rpc('sessions_missing_debriefs', {
    p_min_age: '10 minutes',
    p_max_age: '24 hours',
    p_limit: 100,
  });
  if (error) throw error;
  const rows = (data ?? []) as Array<{ id: string; workspace_id: string }>;
  for (const row of rows) {
    await enqueueSessionCompletionJobs(row.id, row.workspace_id);
  }
  if (rows.length > 0) log.warn({ count: rows.length }, 'Re-enqueued post-session jobs for sessions missing a debrief');
}
