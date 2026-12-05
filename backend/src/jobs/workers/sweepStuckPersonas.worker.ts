import { supabaseAdmin } from '../../config/supabase';
import { publishStatus } from '../../realtime/channels';
import { createLogger } from '../../config/logger';

const log = createLogger('sweep-stuck-personas-worker');
const STUCK_AFTER_MINUTES = 30;

/**
 * AUDIT FIX (PF-04): backstop for every way a persona can stay 'generating' without a job that will ever
 * finish it (lost job, crashed worker after retries, a path that failed without reporting). Anything
 * still generating after STUCK_AFTER_MINUTES is marked failed with a reason, so the client stops polling
 * and offers a retry.
 */
export async function sweepStuckPersonasHandler(): Promise<void> {
  const cutoff = new Date(Date.now() - STUCK_AFTER_MINUTES * 60_000).toISOString();
  const { data: stuck, error } = await supabaseAdmin()
    .from('personas')
    .update({ generation_status: 'failed', generation_error: 'Generating this persona took too long. Please try again.' })
    .eq('generation_status', 'generating')
    .lt('updated_at', cutoff)
    .select('id');
  if (error) throw new Error(`sweep stuck personas failed: ${error.message}`);

  for (const p of stuck ?? []) {
    await supabaseAdmin().from('persona_sources').update({ status: 'extraction_failed' }).eq('persona_id', p.id).in('status', ['pending', 'extracted']);
    await publishStatus('persona', p.id, 'synthesis_failed', { personaId: p.id });
  }
  if (stuck?.length) log.warn({ count: stuck.length }, 'Marked stuck personas as failed');
}
