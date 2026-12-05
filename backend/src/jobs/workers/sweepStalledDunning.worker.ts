import { supabaseAdmin } from '../../config/supabase';
import { enqueueDunningAttempt } from './attemptRenewalCharge.worker';
import { createLogger } from '../../config/logger';

const log = createLogger('sweep-stalled-dunning-worker');
const GRACE_MS = 30 * 60_000;
const PAGE = 200;

/**
 * AUDIT FIX (BL-05d): the renewal worker records "attempt N is due at T" on the subscription in the same
 * statement that marks it past_due, and only then enqueues the delayed job. If the process died in
 * between, the subscription would sit past_due forever with nothing scheduled. This finds past_due
 * subscriptions whose next attempt is overdue and enqueues it. The key is the same deterministic key the
 * worker uses, so if the job does exist this is a no-op.
 */
export async function sweepStalledDunningHandler(): Promise<void> {
  const cutoff = new Date(Date.now() - GRACE_MS).toISOString();
  let after: string | null = null;
  let repaired = 0;
  for (;;) {
    let q = supabaseAdmin()
      .from('subscriptions')
      .select('id, current_period_end, dunning_attempt, dunning_started_at, next_dunning_at')
      .eq('status', 'past_due')
      .not('next_dunning_at', 'is', null)
      .lt('next_dunning_at', cutoff)
      .order('id', { ascending: true })
      .limit(PAGE);
    if (after) q = q.gt('id', after);
    const { data, error } = await q;
    if (error) throw new Error(`sweeping stalled dunning failed: ${error.message}`);
    const rows = data ?? [];
    for (const s of rows) {
      await enqueueDunningAttempt(s.id, s.current_period_end, s.dunning_attempt, s.dunning_started_at ?? s.next_dunning_at, new Date());
      repaired++;
    }
    if (rows.length < PAGE) break;
    after = rows[rows.length - 1].id;
  }
  if (repaired) log.warn({ repaired }, 'Re-enqueued overdue dunning attempts');
}
