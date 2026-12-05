import { Job } from 'bullmq';
import { supabaseAdmin } from '../../config/supabase';
import { createLogger } from '../../config/logger';

const log = createLogger('purge-retention-worker');

const DAY_MS = 86_400_000;
const BATCH = 5_000;
const MAX_BATCHES = 200; // bound one run; the next scheduled run continues

/** Retention periods (days), overridable per deployment. */
export const RETENTION = {
  aiEvaluationsDays: Number(process.env.AI_EVALUATION_RETENTION_DAYS ?? 60),
  aiEvaluationsFlaggedDays: Number(process.env.AI_EVALUATION_FLAGGED_RETENTION_DAYS ?? 180),
  notificationsDays: Number(process.env.NOTIFICATIONS_RETENTION_DAYS ?? 180),
};

async function purgeInBatches(fn: string, args: Record<string, unknown>): Promise<number> {
  let total = 0;
  for (let i = 0; i < MAX_BATCHES; i++) {
    const { data, error } = await supabaseAdmin().rpc(fn, { ...args, p_limit: BATCH });
    if (error) throw new Error(`${fn} failed: ${error.message}`);
    const n = Number(data ?? 0);
    total += n;
    if (n < BATCH) break;
  }
  return total;
}

/**
 * AUDIT FIX (JC-08): ai_scoring_evaluations holds raw model input/output including text derived from founders'
 * messages. It now has a defined retention (default 60 days; rows flagged for human review 180 days) instead of
 * living forever. The weekly reviewer sample only looks at the last 7 days, so nothing downstream is affected.
 */
export async function purgeAiScoringEvaluationsHandler(_job?: Job, now = new Date()): Promise<void> {
  const deleted = await purgeInBatches('purge_ai_scoring_evaluations', {
    p_before: new Date(now.getTime() - RETENTION.aiEvaluationsDays * DAY_MS).toISOString(),
    p_flagged_before: new Date(now.getTime() - RETENTION.aiEvaluationsFlaggedDays * DAY_MS).toISOString(),
  });
  log.info({ deleted }, 'Purged expired AI scoring evaluations');
}

/** AUDIT FIX (JC-07): the notification centre keeps a bounded history (default 180 days). */
export async function purgeOldNotificationsHandler(_job?: Job, now = new Date()): Promise<void> {
  const deleted = await purgeInBatches('purge_notifications_log', {
    p_before: new Date(now.getTime() - RETENTION.notificationsDays * DAY_MS).toISOString(),
  });
  log.info({ deleted }, 'Purged old notifications');
}
