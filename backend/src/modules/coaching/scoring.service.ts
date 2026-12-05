import { supabaseAdmin } from '../../config/supabase';
import { generateSkillScores, generateSessionComparisonSummary } from '../ai/ai.service';
import { createLogger } from '../../config/logger';
import { invalidate, cacheKeys } from '../../config/cache';
import { buildSessionTranscript } from './transcript';

const log = createLogger('scoring-service');

const SCORE_COLUMNS = 'clarity, value, discovery, objection_handling, brevity, cta_strength, composite_score' as const;

interface ComparisonScores {
  clarity: number;
  value: number;
  discovery: number;
  objection_handling: number;
  brevity: number;
  cta_strength: number;
  composite_score: number;
}

export interface SessionComparisonPayload {
  original_scores: ComparisonScores;
  retry_scores: ComparisonScores;
  deltas: Record<keyof ComparisonScores, number>;
  original_goal_achieved: boolean | null;
  retry_goal_achieved: boolean | null;
  summary: string;
}

export async function runSkillScoring(sessionId: string, workspaceId: string, opts: { force?: boolean } = {}): Promise<void> {
  // AUDIT FIX (JC-04): check-then-skip so a retried job does not pay for the AI call again.
  if (!opts.force) {
    const { data: existing, error: existsError } = await supabaseAdmin().from('session_skill_scores').select('session_id').eq('session_id', sessionId).maybeSingle();
    if (existsError) throw new Error(`checking for existing scores failed: ${existsError.message}`);
    if (existing) {
      log.info({ sessionId }, 'Skill scores already exist — skipping scoring');
      return;
    }
  }

  const transcript = await buildSessionTranscript(sessionId);
  const scores = await generateSkillScores(workspaceId, transcript);

  const composite =
    (scores.clarity + scores.value + scores.discovery + scores.objection_handling + scores.brevity + scores.cta_strength) / 6;

  // AUDIT FIX (JC-02): checked write — throw so the queue retries and "scoring_ready" is never published early.
  const { error: writeError } = await supabaseAdmin().from('session_skill_scores').upsert(
    {
      session_id: sessionId,
      clarity: scores.clarity,
      value: scores.value,
      discovery: scores.discovery,
      objection_handling: scores.objection_handling,
      brevity: scores.brevity,
      cta_strength: scores.cta_strength,
      composite_score: composite,
      weakest_axis: scores.weakest_axis,
      strongest_axis: scores.strongest_axis,
    },
    { onConflict: 'session_id' }
  );
  if (writeError) throw new Error(`saving skill scores failed: ${writeError.message}`);

  log.info({ sessionId, composite }, 'Skill scoring generated');
}

/**
 * Recomputes the rolling user_skill_trend snapshot.
 * AUDIT FIX (JC-03): one row per user/workspace/UTC day (the database upserts it), so the table grows with
 * days of activity rather than with sessions scored, and old rows are pruned by the same call.
 */
export async function recomputeSkillTrendForUser(userId: string, workspaceId: string): Promise<void> {
  const { error } = await supabaseAdmin().rpc('recompute_user_skill_trend', { p_user_id: userId, p_workspace_id: workspaceId });
  if (error) throw new Error(`recomputing the skill trend failed: ${error.message}`);
  await invalidate(cacheKeys.skillTrend(userId, workspaceId));
}

/**
 * Computes (and persists) the comparison between a retry session and the
 * original session it was retried from. Used two ways, per the product
 * decision to support both:
 *   1. Called automatically from scoreSessionSkills.worker.ts right after
 *      a retry session's own scoring finishes, so the comparison is
 *      usually already sitting in session_retries by the time anyone
 *      looks for it.
 *   2. Called on-demand from GET /sessions/:id/comparison as a fallback,
 *      for the case where someone checks before that background path has
 *      had time to run.
 * Both call sites share this one function rather than duplicating the
 * fetch-both-sessions-and-compute logic.
 *
 * Returns null (not an error) if either session doesn't have skill
 * scores yet — a normal, expected transient state (scoring is itself an
 * async job), not a failure. Idempotent: upserts on retry_session_id, so
 * calling this twice for the same retry is safe and just recomputes.
 */
export async function computeSessionComparison(
  retrySessionId: string,
  workspaceId: string
): Promise<SessionComparisonPayload | null> {
  const { data: retrySession } = await supabaseAdmin()
    .from('practice_sessions')
    .select('id, retry_of_session_id')
    .eq('id', retrySessionId)
    .eq('workspace_id', workspaceId)
    .maybeSingle();

  if (!retrySession?.retry_of_session_id) return null;
  const originalSessionId = retrySession.retry_of_session_id;

  const [{ data: originalScores }, { data: retryScores }, { data: originalGoal }, { data: retryGoal }] = await Promise.all([
    supabaseAdmin().from('session_skill_scores').select(SCORE_COLUMNS).eq('session_id', originalSessionId).maybeSingle(),
    supabaseAdmin().from('session_skill_scores').select(SCORE_COLUMNS).eq('session_id', retrySessionId).maybeSingle(),
    supabaseAdmin().from('session_goals').select('goal_achieved').eq('session_id', originalSessionId).maybeSingle(),
    supabaseAdmin().from('session_goals').select('goal_achieved').eq('session_id', retrySessionId).maybeSingle(),
  ]);

  // Both sessions must be scored before a comparison means anything —
  // scoring is itself an async job, so this is a normal transient state
  // right after a retry completes, not an error condition.
  if (!originalScores || !retryScores) return null;

  const AXES: (keyof ComparisonScores)[] = ['clarity', 'value', 'discovery', 'objection_handling', 'brevity', 'cta_strength', 'composite_score'];
  const deltas = Object.fromEntries(AXES.map((axis) => [axis, retryScores[axis] - originalScores[axis]])) as Record<
    keyof ComparisonScores,
    number
  >;

  let summary: string;
  try {
    const result = await generateSessionComparisonSummary(workspaceId, {
      original: { scores: originalScores, goalAchieved: originalGoal?.goal_achieved ?? null },
      retry: { scores: retryScores, goalAchieved: retryGoal?.goal_achieved ?? null },
    });
    summary = result.summary;
  } catch (err) {
    // Best-effort for the summary sentence specifically — the numeric
    // comparison (the part that matters most, and the part this function
    // computes exactly rather than trusting the model with) is still
    // saved even if the AI summary call fails.
    log.warn({ err, retrySessionId }, 'Session comparison summary generation failed — saving numeric comparison without it');
    summary = `Composite score ${deltas.composite_score >= 0 ? 'improved' : 'changed'} by ${Math.abs(Math.round(deltas.composite_score))} points on this retry.`;
  }

  const payload: SessionComparisonPayload = {
    original_scores: originalScores,
    retry_scores: retryScores,
    deltas,
    original_goal_achieved: originalGoal?.goal_achieved ?? null,
    retry_goal_achieved: retryGoal?.goal_achieved ?? null,
    summary,
  };

  // AUDIT FIX (JC-01): original_session_id is NOT NULL and the upsert target
  // needs a unique constraint (migration 0020). The write is still best
  // effort — the computed comparison is returned either way — but a failure
  // is now logged instead of silently ignored.
  const { error: saveError } = await supabaseAdmin()
    .from('session_retries')
    .upsert(
      { original_session_id: originalSessionId, retry_session_id: retrySessionId, comparison: payload },
      { onConflict: 'retry_session_id' }
    );
  if (saveError) {
    log.error({ err: saveError, retrySessionId }, 'Failed to persist session comparison');
  }

  return payload;
}
