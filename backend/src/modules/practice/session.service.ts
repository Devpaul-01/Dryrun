import { forWorkspace } from '../../lib/scopedDb';
import { supabaseAdmin } from '../../config/supabase';
import { ApiError } from '../../lib/apiError';
import { getSessionQuota } from '../billing/entitlements';
import { trackEvent } from '../analytics/analytics.service';
import { generateBuyerReply, generatePersona } from '../ai/ai.service';
import { enqueue } from '../../jobs/queues';
import { MAX_STACKED_PRESSURE_MODIFIERS } from './scenario.config';
import { invalidateTag, invalidate, cacheKeys, cacheTags } from '../../config/cache';
import { randomUUID } from 'crypto';
import { withRedisLock } from '../../lib/redisLock';
import { createLogger } from '../../config/logger';

const log = createLogger('session-service');

const HISTORY_WINDOW_SIZE = 20; // bounded recent-window, not full unbounded transcript
const NATURAL_ENDING_EXTRA_EXCHANGES = 3;
const SUMMARIZE_EVERY_N_MESSAGES = 30; // triggers the background conversation-summarization job

interface CreateSessionInput {
  userId: string;
  workspaceId: string;
  scenarioType: string;
  pressureModifiers: string[];
  difficultyOverride?: string;
  personaId?: string;
  goal?: { goalType: string; customText?: string };
}

async function getDifficultyForUser(userId: string): Promise<string> {
  // AUDIT FIX (PS-06): count with a head request instead of loading every completed session.
  const { count, error } = await supabaseAdmin()
    .from('practice_sessions')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', userId)
    .eq('status', 'completed');
  if (error) throw ApiError.internal();
  const total = count ?? 0;
  if (total < 5) return 'beginner';
  if (total < 15) return 'standard';
  if (total < 30) return 'advanced';
  return 'expert';
}

async function getPracticeProfile(userId: string, workspaceId: string) {
  const { data } = await supabaseAdmin()
    .from('practice_profiles')
    .select('product_description, target_audience, tone_preference')
    .eq('user_id', userId)
    .eq('workspace_id', workspaceId)
    .maybeSingle();
  if (!data) {
    throw ApiError.badRequest('Complete Instant Setup (product/audience) before starting a session.');
  }
  return data;
}

export async function createSession(input: CreateSessionInput & { retryOfSessionId?: string; reusePersona?: { id: string; snapshot: Record<string, unknown> } }) {
  if (input.pressureModifiers.length > MAX_STACKED_PRESSURE_MODIFIERS) {
    throw ApiError.badRequest(`At most ${MAX_STACKED_PRESSURE_MODIFIERS} pressure modifiers may be stacked.`);
  }

  const difficulty = input.difficultyOverride ?? (await getDifficultyForUser(input.userId));

  // AUDIT FIX (PS-06): everything that can fail or take time (persona lookup /
  // generation) happens BEFORE any session row exists, and the session is then
  // inserted once, already `active`, with its baseline snapshot and goal in a
  // single transaction (create_active_session). No orphan `pending` rows.
  let personaSnapshot: Record<string, unknown>;
  let personaId: string;

  if (input.reusePersona) {
    personaId = input.reusePersona.id;
    personaSnapshot = input.reusePersona.snapshot;
  } else if (input.personaId) {
    const { data: persona, error: personaError } = await supabaseAdmin()
      .from('personas')
      .select('*')
      .eq('id', input.personaId)
      .eq('workspace_id', input.workspaceId)
      .is('deleted_at', null)
      .eq('generation_status', 'ready')
      .maybeSingle();
    if (personaError) throw ApiError.internal();
    if (!persona) throw ApiError.notFound('Persona not found or not ready yet.');
    personaId = persona.id;
    personaSnapshot = persona;
  } else {
    const practiceProfile = await getPracticeProfile(input.userId, input.workspaceId);
    const generated = await generatePersona({
      workspaceId: input.workspaceId,
      practiceProfile: {
        productDescription: practiceProfile.product_description,
        targetAudience: practiceProfile.target_audience,
      },
      scenarioType: input.scenarioType,
    });

    const { data: persona, error: personaError } = await supabaseAdmin()
      .from('personas')
      .insert({
        workspace_id: input.workspaceId,
        created_by_user_id: input.userId,
        name: generated.name,
        role: generated.role,
        company_context: generated.company_context,
        main_pain: generated.main_pain,
        skepticism_about: generated.skepticism_about,
        communication_style: generated.communication_style,
        hidden_motivations: generated.hidden_motivations,
        source_type: 'generated',
        reusable: true,
        // generatePersona() above has already completed synchronously, so this
        // persona is genuinely ready immediately (same as createManualPersona).
        generation_status: 'ready',
      })
      .select('*')
      .single();
    if (personaError || !persona) throw ApiError.internal('Failed to create persona.');
    personaId = persona.id;
    personaSnapshot = { ...persona, interest_score: generated.interest_score, trust_score: generated.trust_score };
  }

  const title = `${input.scenarioType.replace(/_/g, ' ')} — ${(personaSnapshot as any).name ?? 'Practice'}`;

  // AUDIT FIX (BL-11): the monthly limit is enforced inside the creating transaction, so concurrent
  // requests cannot both slip under it (the route-level check is only a fast early exit).
  const quota = await getSessionQuota(input.workspaceId);

  const { data: sessionId, error: sessionError } = await supabaseAdmin().rpc('create_active_session', {
    p_user_id: input.userId,
    p_workspace_id: input.workspaceId,
    p_scenario_type: input.scenarioType,
    p_pressure_modifiers: input.pressureModifiers,
    p_difficulty: difficulty,
    p_persona_id: personaId,
    p_persona_snapshot: personaSnapshot,
    p_title: title,
    p_interest: (personaSnapshot as any).interest_score ?? 30,
    p_trust: (personaSnapshot as any).trust_score ?? 15,
    p_goal_type: input.goal?.goalType ?? null,
    p_goal_text: input.goal?.customText ?? null,
    p_retry_of_session_id: input.retryOfSessionId ?? null,
    p_session_limit: quota.limit,
    p_period_start: quota.periodStart.toISOString(),
  });
  if (sessionError && String(sessionError.message).includes('SESSION_LIMIT_REACHED')) {
    throw ApiError.featureGate('SESSION_LIMIT_REACHED', { plan: quota.planKey, limit: quota.limit });
  }
  if (sessionError || !sessionId) {
    log.error({ err: sessionError }, 'create_active_session failed');
    throw ApiError.internal('Failed to create session.');
  }

  const ctx = { userId: input.userId, workspaceId: input.workspaceId, sessionId: sessionId as string };
  if (input.goal) {
    await trackEvent('session_goal_set', ctx, { goalType: input.goal.goalType });
  }
  await trackEvent('session_started', ctx, { scenarioType: input.scenarioType, difficulty });

  await invalidateTag(cacheTags.sessionsUserWorkspace(input.workspaceId, input.userId));

  return getSessionById(sessionId as string, input.workspaceId, input.userId);
}

/**
 * SECURITY FIX: this used to be scoped by workspace_id alone, meaning any
 * member of a workspace could fetch, rename, archive, view messages of,
 * or attach files to ANY other member's session by ID — every one of
 * this function's 10 call sites already had the calling user's ID
 * available and simply never passed it through for an ownership check.
 * deleteSession() was the one exception, already doing this check
 * itself inline; this fix moves that same check into the shared
 * function so every caller gets it for free, matching the product's
 * actual privacy model already established elsewhere (see
 * workspace.service.ts's getAggregateTeamProgress, which is deliberately
 * backed by a separate query path specifically so it can NEVER select
 * raw session content — individual sessions are owner-private, only
 * aggregate stats are workspace-visible to non-member roles).
 */
export async function getSessionById(sessionId: string, workspaceId: string, requestingUserId: string) {
  const { data, error } = await supabaseAdmin()
    .from('practice_sessions')
    .select('*')
    .eq('id', sessionId)
    .eq('workspace_id', workspaceId)
    .single();
  if (error || !data) throw ApiError.notFound('Session not found.');
  if (data.user_id !== requestingUserId) {
    // 403, not 404 — matches this codebase's existing convention for the
    // same situation (deleteSession's inline check below, and
    // debrief.service.ts's getReplay), rather than introducing a
    // competing not-found-to-avoid-enumeration pattern of its own.
    throw ApiError.forbidden('You can only access your own sessions.');
  }
  return data;
}

export async function renameSession(sessionId: string, workspaceId: string, userId: string, title: string) {
  const { data, error } = await supabaseAdmin()
    .from('practice_sessions')
    .update({ title })
    .eq('id', sessionId)
    .eq('workspace_id', workspaceId)
    .eq('user_id', userId)
    .select('id, title')
    .single();
  if (error || !data) throw ApiError.notFound('Session not found.');

  await invalidateTag(cacheTags.sessionsUserWorkspace(workspaceId, userId));
  return data;
}

/**
 * Archiving/unarchiving moves a session between the active and archived
 * cached list buckets — both must be invalidated, not just the bucket
 * being transitioned into, since the session also disappears from the
 * other bucket's cached page.
 */
export async function setArchived(sessionId: string, workspaceId: string, userId: string, archived: boolean) {
  const { data, error } = await supabaseAdmin()
    .from('practice_sessions')
    .update({ archived_at: archived ? new Date().toISOString() : null })
    .eq('id', sessionId)
    .eq('workspace_id', workspaceId)
    .eq('user_id', userId)
    .select('id')
    .maybeSingle();
  if (error || !data) throw ApiError.notFound('Session not found.');

  await invalidateTag(cacheTags.sessionsUserWorkspace(workspaceId, userId));
}

export async function deleteSession(sessionId: string, workspaceId: string, userId: string) {
  const session = await getSessionById(sessionId, workspaceId, userId);
  // getSessionById now enforces ownership itself; this check is kept as
  // defense-in-depth rather than removed, so a future change to that
  // shared function can't silently regress this specific caller's
  // guarantee without a second, independent line also needing to change.
  if (session.user_id !== userId) throw ApiError.forbidden();
  if (!['pending', 'active'].includes(session.status)) {
    throw ApiError.conflict('Completed sessions cannot be deleted — they are used for skill tracking.');
  }
  await forWorkspace({ workspaceId, userId }).table('practice_sessions').delete().eq('id', sessionId);
  await invalidateTag(cacheTags.sessionsUserWorkspace(workspaceId, userId));
}

/**
 * Verifies attachment uploads belong to the caller's workspace and user, are
 * session-context uploads, and are not flagged by the antivirus scan (PS-10).
 */
export async function assertUsableAttachments(uploadIds: string[], workspaceId: string, userId: string): Promise<void> {
  if (uploadIds.length === 0) return;
  const unique = [...new Set(uploadIds)];
  const { data, error } = await supabaseAdmin()
    .from('uploads')
    .select('id, av_scan_status, status, purpose')
    .in('id', unique)
    .eq('workspace_id', workspaceId)
    .eq('user_id', userId);
  if (error) throw ApiError.internal();
  const rows = data ?? [];
  if (rows.length !== unique.length) throw ApiError.badRequest('One or more attachments were not found.');
  if (rows.some((u: any) => u.av_scan_status === 'flagged' || u.status === 'failed')) {
    throw ApiError.badRequest('One or more attachments failed the security scan.');
  }
  if (rows.some((u: any) => u.purpose !== 'session_context')) {
    throw ApiError.badRequest('One or more attachments cannot be used in a session.');
  }
}

interface SendMessageInput {
  sessionId: string;
  workspaceId: string;
  userId: string;
  content: string;
  attachmentUploadIds: string[];
  /** Client-generated id (the Idempotency-Key): makes a re-send after an app restart a no-op (PS-14). */
  clientMessageId?: string;
}

/**
 * The live-turn message flow. Never queued — must return synchronously
 * within the request cycle the user is waiting on (architecture doc §8.2).
 *
 * AUDIT FIX (PS-03/PS-04): turns for one session are serialized by a Redis
 * lock (a concurrent send gets 409 TURN_IN_PROGRESS), the AI reply is generated
 * BEFORE anything is written, and the user message, buyer reply, state snapshot
 * and attachments are then persisted in one transaction (record_session_turn).
 * A provider outage therefore leaves the transcript untouched, and a retry can
 * never duplicate the user's message.
 */
export async function sendMessage(input: SendMessageInput) {
  const outcome = await withRedisLock(`session-turn:${input.sessionId}`, () => runTurn(input), { ttlSeconds: 60 });
  if (!outcome.acquired) {
    throw new ApiError(409, 'TURN_IN_PROGRESS', 'Your previous message is still being answered. Please wait a moment.');
  }
  return outcome.value;
}

/** Latest persisted buyer meters for a session, in the shape the live screen uses (PS-09). */
export async function getLiveState(sessionId: string) {
  return liveStateFrom(await latestSnapshotFor(sessionId));
}

async function latestSnapshotFor(sessionId: string) {
  const { data } = await supabaseAdmin()
    .from('session_state_snapshots')
    .select('*')
    .eq('session_id', sessionId)
    .order('sequence_index', { ascending: false })
    .limit(1)
    .maybeSingle();
  return data;
}

function liveStateFrom(snapshot: any) {
  return {
    interest: Number(snapshot?.interest ?? 30),
    trust: Number(snapshot?.trust ?? 15),
    confusion: Number(snapshot?.confusion ?? 0),
    buying_intent: Number(snapshot?.buying_intent ?? 0),
    objection_likelihood: Number(snapshot?.objection_likelihood ?? 0),
    momentum: Number(snapshot?.momentum ?? 0),
  };
}

/** Re-answers a send that was already persisted under the same client message id. */
async function replayPersistedTurn(sessionId: string, userMessage: { id: string; sequence_index: number }) {
  const { data: buyer } = await supabaseAdmin()
    .from('session_messages')
    .select('id, content')
    .eq('session_id', sessionId)
    .eq('sequence_index', userMessage.sequence_index + 1)
    .maybeSingle();
  const { data: snapshot } = await supabaseAdmin()
    .from('session_state_snapshots')
    .select('*')
    .eq('session_id', sessionId)
    .eq('sequence_index', userMessage.sequence_index + 1)
    .maybeSingle();
  return {
    message_ids: [userMessage.id, buyer?.id].filter(Boolean),
    reply: buyer?.content ?? '',
    live_state: liveStateFrom(snapshot),
    natural_ending: null,
    goal_achieved: false,
    replayed: true,
  };
}

async function runTurn(input: SendMessageInput) {
  const session = await getSessionById(input.sessionId, input.workspaceId, input.userId);
  if (session.status !== 'active') {
    throw ApiError.conflict('This session has already ended.');
  }

  if (input.clientMessageId) {
    const { data: existing } = await supabaseAdmin()
      .from('session_messages')
      .select('id, sequence_index')
      .eq('session_id', input.sessionId)
      .eq('client_message_id', input.clientMessageId)
      .maybeSingle();
    if (existing) return replayPersistedTurn(input.sessionId, existing);
  }

  await assertUsableAttachments(input.attachmentUploadIds, input.workspaceId, input.userId);

  const { data: goalRow } = await supabaseAdmin()
    .from('session_goals')
    .select('goal_type, custom_text, goal_achieved')
    .eq('session_id', input.sessionId)
    .maybeSingle();

  // Context: a background summary covers older turns (see summarizeConversation.worker.ts).
  // When one exists, send every message after what it covers (bounded) so there is no
  // hole between the summary and the live window (PS-08); otherwise the last N messages.
  const { data: summaryRow } = await supabaseAdmin()
    .from('session_context_summaries')
    .select('summary_text, covers_up_to_sequence_index')
    .eq('session_id', input.sessionId)
    .maybeSingle();

  let historyQuery = supabaseAdmin()
    .from('session_messages')
    .select('role, content')
    .eq('session_id', input.sessionId)
    .in('role', ['user', 'buyer'])
    .order('sequence_index', { ascending: false })
    .limit(summaryRow ? HISTORY_WINDOW_SIZE + SUMMARIZE_EVERY_N_MESSAGES : HISTORY_WINDOW_SIZE);
  if (summaryRow) historyQuery = historyQuery.gt('sequence_index', summaryRow.covers_up_to_sequence_index);
  const { data: history } = await historyQuery;

  // The new message is NOT in the transcript yet (it is persisted together with
  // the reply), so it appears exactly once in the prompt (PS-07).
  const boundedHistory = (history ?? [])
    .reverse()
    .map((m) => ({ role: m.role as 'user' | 'buyer', content: m.content }));

  const latestSnapshot = await latestSnapshotFor(input.sessionId);
  const userMessageId = randomUUID();

  // Throws ApiError (503 AI_UNAVAILABLE / 429 budget) on provider problems —
  // nothing has been written at this point.
  const { response, evaluationId, isFallback } = await generateBuyerReply({
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    messageId: userMessageId,
    personaSnapshot: session.persona_snapshot,
    scenarioType: session.scenario_type,
    pressureModifiers: session.pressure_modifiers ?? [],
    difficultyLevel: session.difficulty_level,
    sessionGoal: goalRow ? { goalType: goalRow.goal_type, customText: goalRow.custom_text ?? undefined, } : null,
    summary: summaryRow?.summary_text ?? null,
    boundedHistory,
    newUserMessage: input.content,
  });

  // The model produced nothing usable twice in a row. Do not fabricate a buyer
  // line into the transcript: report a retryable error; the user's message was never saved.
  if (isFallback) throw ApiError.aiUnavailable();

  // Momentum is computed server-side — never AI-generated — as a rolling
  // average of accepted interest_delta over the last 3 turns.
  const { data: recentSnapshots } = await supabaseAdmin()
    .from('session_state_snapshots')
    .select('interest')
    .eq('session_id', input.sessionId)
    .order('sequence_index', { ascending: false })
    .limit(3);

  const newInterest = clamp((Number(latestSnapshot?.interest) || 30) + response.state_delta.interest_delta, 0, 100);
  const newTrust = clamp((Number(latestSnapshot?.trust) || 15) + response.state_delta.trust_delta, 0, 100);
  const newConfusion = clamp((Number(latestSnapshot?.confusion) || 0) + response.state_delta.confusion_delta, 0, 100);
  const interestHistory = [...(recentSnapshots ?? []).map((s) => Number(s.interest)).reverse(), newInterest];
  const momentum = computeMomentum(interestHistory);

  const { data: turn, error: turnError } = await supabaseAdmin().rpc('record_session_turn', {
    p_session_id: input.sessionId,
    p_user_id: input.userId,
    p_expected_next_seq: session.next_sequence_index,
    p_user_message_id: userMessageId,
    p_user_content: input.content,
    p_client_message_id: input.clientMessageId ?? null,
    p_buyer_content: response.reply,
    p_internal_monologue: response.internal_monologue,
    p_monologue_severity: response.monologue_severity,
    p_interest: newInterest,
    p_trust: newTrust,
    p_confusion: newConfusion,
    p_buying_intent: response.buying_intent_score,
    p_objection_likelihood: response.objection_likelihood_score,
    p_momentum: momentum,
    p_prompt_version: 'v1.0.0-live-turn',
    p_attachment_upload_ids: input.attachmentUploadIds,
    p_evaluation_id: evaluationId || null,
    p_accepted_delta: response.state_delta,
  });
  if (turnError) {
    const msg = turnError.message ?? '';
    if (msg.includes('SESSION_NOT_ACTIVE')) throw ApiError.conflict('This session has already ended.');
    if (msg.includes('SESSION_NOT_FOUND')) throw ApiError.notFound('Session not found.');
    if (msg.includes('TURN_CONFLICT')) {
      throw new ApiError(409, 'TURN_IN_PROGRESS', 'The conversation changed while the reply was being written. Please send your message again.');
    }
    // A duplicate client_message_id means a parallel attempt already saved this turn.
    if (turnError.code === '23505' && input.clientMessageId) {
      const { data: existing } = await supabaseAdmin()
        .from('session_messages')
        .select('id, sequence_index')
        .eq('session_id', input.sessionId)
        .eq('client_message_id', input.clientMessageId)
        .maybeSingle();
      if (existing) return replayPersistedTurn(input.sessionId, existing);
    }
    log.error({ err: turnError, sessionId: input.sessionId }, 'record_session_turn failed');
    throw ApiError.internal('Failed to record your message. Please try again.');
  }
  const saved = Array.isArray(turn) ? turn[0] : turn;
  const buyerSeq: number = saved.buyer_seq;

  // GOAL ACHIEVEMENT: a goal being achieved ends the session directly — a
  // deliberate product decision. The sticky-lock check (goalRow?.goal_achieved
  // already true) means this fires only once per session.
  let justAchievedGoal = false;
  if (goalRow && response.goal_achieved && !goalRow.goal_achieved && response.goal_achieved.achieved) {
    const { error: goalError } = await supabaseAdmin()
      .from('session_goals')
      .update({ goal_achieved: true })
      .eq('session_id', input.sessionId);
    if (goalError) log.error({ err: goalError, sessionId: input.sessionId }, 'Failed to record goal achievement');
    else justAchievedGoal = true;
  }

  const ctx = { userId: input.userId, workspaceId: input.workspaceId, sessionId: input.sessionId };
  await trackEvent('session_message_sent', ctx, {});
  await trackEvent('session_state_updated', ctx, { interest: newInterest, trust: newTrust, momentum });

  // Best-effort background work: a queue outage must not fail a turn that is already saved.
  if (evaluationId) {
    await enqueue('ai-derivative', 'run_async_scoring_consistency_check', { evaluationId }, { idempotencyKey: `consistency-${evaluationId}` }).catch((err) =>
      log.warn({ err, evaluationId }, 'Failed to enqueue consistency check')
    );
  }

  // Summarize on message count (indexes are gapless now that turns are atomic).
  const totalMessages = buyerSeq + 1;
  if (totalMessages % SUMMARIZE_EVERY_N_MESSAGES === 0) {
    await enqueue(
      'ai-derivative',
      'summarize_conversation',
      { sessionId: input.sessionId, workspaceId: input.workspaceId, upToSequenceIndex: Math.max(0, buyerSeq - HISTORY_WINDOW_SIZE) },
      { idempotencyKey: `summarize:${input.sessionId}:${buyerSeq}` }
    ).catch((err) => log.warn({ err, sessionId: input.sessionId }, 'Failed to enqueue conversation summary'));
  }

  if (justAchievedGoal) {
    await endSession(input.sessionId, input.workspaceId, input.userId);
  }

  return {
    message_ids: [userMessageId, saved.buyer_message_id],
    reply: response.reply,
    live_state: {
      interest: newInterest,
      trust: newTrust,
      confusion: newConfusion,
      buying_intent: response.buying_intent_score,
      objection_likelihood: response.objection_likelihood_score,
      momentum,
    },
    natural_ending: response.natural_ending ?? null,
    goal_achieved: justAchievedGoal,
  };
}

/** User accepts continuing past a signaled natural ending — never auto-ended silently. */
export async function continueSession(sessionId: string, workspaceId: string, userId: string) {
  const session = await getSessionById(sessionId, workspaceId, userId);
  if (session.status !== 'active') throw ApiError.conflict('This session has already ended.');
  await trackEvent('session_continued_past_ending', { userId, workspaceId, sessionId }, {});
  return { extra_exchanges_allowed: NATURAL_ENDING_EXTRA_EXCHANGES };
}

export async function endSession(sessionId: string, workspaceId: string, userId: string) {
  await getSessionById(sessionId, workspaceId, userId); // 404/403

  // AUDIT FIX (PS-05): atomic transition. Only the caller whose UPDATE actually
  // flips the row enqueues work; concurrent/repeated ends see zero rows.
  const { data: transitioned, error } = await supabaseAdmin()
    .from('practice_sessions')
    .update({ status: 'completed', completed_at: new Date().toISOString() })
    .eq('id', sessionId)
    .eq('user_id', userId)
    .neq('status', 'completed')
    .select('id')
    .maybeSingle();
  if (error) throw ApiError.internal('Failed to end session.');
  if (!transitioned) return { already_completed: true };

  await enqueueSessionCompletionJobs(sessionId, workspaceId);

  await trackEvent('session_completed', { userId, workspaceId, sessionId }, {});

  // dashboard.last_session reads the most recently completed session
  // directly — this write invalidates it immediately rather than waiting
  // out the dashboard's 5-minute TTL.
  await invalidateTag(cacheTags.sessionsUserWorkspace(workspaceId, userId));
  await invalidate(cacheKeys.dashboard(workspaceId, userId));

  return { already_completed: false };
}

/**
 * Debrief + skill scoring jobs, keyed by session so duplicates collapse. If the
 * queue is unavailable the session is already `completed`; the
 * sweep_missing_debriefs maintenance job re-enqueues these later.
 */
export async function enqueueSessionCompletionJobs(sessionId: string, workspaceId: string): Promise<void> {
  try {
    await enqueue('ai-derivative', 'generate_debrief', { sessionId, workspaceId }, { idempotencyKey: `debrief:${sessionId}` });
    await enqueue('ai-derivative', 'score_session_skills', { sessionId, workspaceId }, { idempotencyKey: `score:${sessionId}` });
  } catch (err) {
    log.error({ err, sessionId }, 'Failed to enqueue post-session jobs — the debrief sweeper will retry');
  }
}

export async function retrySession(sessionId: string, workspaceId: string, userId: string) {
  const original = await getSessionById(sessionId, workspaceId, userId);
  if (original.status !== 'completed') throw ApiError.badRequest('Original session must be completed first.');

  // The retry is meant to be compared against the original, so it must be the
  // SAME exercise: same buyer (frozen persona snapshot — HIGH-3), same
  // difficulty, same pressure modifiers and the same goal (PS-11). The link back
  // to the original is written in the same transaction that creates the session.
  const { data: goal } = await supabaseAdmin()
    .from('session_goals')
    .select('goal_type, custom_text')
    .eq('session_id', sessionId)
    .maybeSingle();

  const retry = await createSession({
    userId,
    workspaceId,
    scenarioType: original.scenario_type,
    pressureModifiers: original.pressure_modifiers ?? [],
    difficultyOverride: original.difficulty_level,
    goal: goal ? { goalType: goal.goal_type, customText: goal.custom_text ?? undefined } : undefined,
    retryOfSessionId: sessionId,
    ...(original.persona_id && original.persona_snapshot
      ? { reusePersona: { id: original.persona_id, snapshot: original.persona_snapshot as Record<string, unknown> } }
      : { personaId: original.persona_id ?? undefined }),
  });

  await trackEvent('retry_started', { userId, workspaceId, sessionId: retry.id }, { originalSessionId: sessionId });
  return retry;
}

// FIX (audit finding H1): this used to derive the next sequence_index by
// COUNTing existing session_messages rows for a session — a read-then-use
// pattern that races under concurrent requests for the same session (a
// realistic trigger on a mobile app: a client retry after a slow/dropped
// response, or a double-tap before the send button disables). Two
// concurrent callers could both read the same count, both compute the
// same sequence_index, and the second INSERT would fail outright on
// session_messages' unique(session_id, sequence_index) constraint,
// surfacing as a generic 500 on the hottest write path in the product.
// Fixed with allocate_session_sequence_index(), a single atomic
// UPDATE ... RETURNING wrapped in a Postgres function (see
// src/db/migrations/0009_atomic_session_sequence.sql) — the read-modify-write
// now happens as one indivisible statement at the database level, the
// same class of fix already applied elsewhere in this codebase via
// Lua-scripted Redis primitives (config/redis.ts).
export async function nextSequenceIndex(sessionId: string): Promise<number> {
  const { data, error } = await supabaseAdmin().rpc('allocate_session_sequence_index', {
    p_session_id: sessionId,
  });
  if (error || data == null) {
    throw ApiError.internal('Failed to allocate message sequence.');
  }
  return data as number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function computeMomentum(interestValues: number[]): number {
  if (interestValues.length < 2) return 0;
  const deltas: number[] = [];
  for (let i = 1; i < interestValues.length; i++) {
    deltas.push(interestValues[i] - interestValues[i - 1]);
  }
  return deltas.reduce((a, b) => a + b, 0) / deltas.length;
}
