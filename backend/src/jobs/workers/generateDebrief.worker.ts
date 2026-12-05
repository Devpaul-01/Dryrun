import { Job } from 'bullmq';
import { runDebriefGeneration } from '../../modules/coaching/debrief.service';
import { publishStatus } from '../../realtime/channels';
import { notify } from '../../modules/notifications/notifications.service';
import { supabaseAdmin } from '../../config/supabase';

export async function generateDebriefHandler(job: Job<{ sessionId: string; workspaceId: string }>): Promise<void> {
  const { sessionId, workspaceId } = job.data;
  // Throws if the debrief could not be generated OR saved (JC-02): the event below only follows a real row.
  await runDebriefGeneration(sessionId, workspaceId);
  await publishStatus('session', sessionId, 'debrief_ready', { sessionId });

  const { data: session, error: sessionError } = await supabaseAdmin().from('practice_sessions').select('user_id').eq('id', sessionId).maybeSingle();
  if (sessionError) throw new Error(`loading session failed: ${sessionError.message}`);
  if (!session) return;
  const { data: prefs, error: prefsError } = await supabaseAdmin()
    .from('notification_preferences')
    .select('async_ready_push_enabled')
    .eq('user_id', session.user_id)
    .maybeSingle();
  if (prefsError) throw new Error(`loading notification preferences failed: ${prefsError.message}`);
  if (prefs?.async_ready_push_enabled) {
    await notify({
      userId: session.user_id,
      channel: 'push',
      type: 'debrief_ready',
      title: 'Your debrief is ready',
      body: 'See how that practice session went.',
      data: { sessionId },
      dedupeKey: `debrief_ready:${sessionId}`, // a retried job never pushes twice (JC-07)
    });
  }
}
