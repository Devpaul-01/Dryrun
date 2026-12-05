import { Job } from 'bullmq';
import { runSkillScoring, computeSessionComparison } from '../../modules/coaching/scoring.service';
import { checkAndAwardBadges } from '../../modules/coaching/badges.service';
import { publishStatus } from '../../realtime/channels';
import { enqueue } from '../queues';
import { supabaseAdmin } from '../../config/supabase';

export async function scoreSessionSkillsHandler(job: Job<{ sessionId: string; workspaceId: string }>): Promise<void> {
  const { sessionId, workspaceId } = job.data;
  await runSkillScoring(sessionId, workspaceId);
  await publishStatus('session', sessionId, 'scoring_ready', { sessionId });

  const { data: session, error: sessionError } = await supabaseAdmin()
    .from('practice_sessions')
    .select('user_id, scenario_type, retry_of_session_id')
    .eq('id', sessionId)
    .maybeSingle();
  if (sessionError) throw new Error(`loading session failed: ${sessionError.message}`);

  if (session) {
    // Badges are a side effect of scoring completion, not a separate polling job.
    await checkAndAwardBadges(session.user_id, workspaceId, session.scenario_type);
    // Keyed per scored session: a retried scoring job enqueues each follow-up once (JC-04).
    await enqueue('ai-derivative', 'recompute_skill_trend', { userId: session.user_id, workspaceId }, { idempotencyKey: `trend:${sessionId}` });
    await enqueue('ai-derivative', 'recompute_curriculum', { userId: session.user_id, workspaceId }, { idempotencyKey: `curriculum:${sessionId}` });

    // If this session is a retry, its own scoring is now available —
    // attempt the comparison now rather than waiting for someone to poll
    // GET /:id/comparison. computeSessionComparison returns null (not an
    // error) if the ORIGINAL session isn't scored for some reason, which
    // this call site doesn't need to handle specially — GET /:id/comparison
    // will just recompute on-demand later if this attempt comes back empty.
    if (session.retry_of_session_id) {
      // Skip the AI summary call when the comparison is already stored (JC-04).
      const { data: stored } = await supabaseAdmin().from('session_retries').select('retry_session_id').eq('retry_session_id', sessionId).maybeSingle();
      if (!stored) await computeSessionComparison(sessionId, workspaceId);
    }
  }
}
