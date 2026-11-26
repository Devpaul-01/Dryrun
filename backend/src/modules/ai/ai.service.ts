import { supabaseAdmin } from '../../config/supabase';
import { callWithFallback } from './fallbackChain';
import {
  buildLiveTurnPrompt,
  buildPersonaSynthesisPrompt,
  buildDebriefPrompt,
  buildScoringPrompt,
  buildPlaybookPrompt,
  buildSessionComparisonPrompt,
  CURRENT_PROMPT_VERSION,
} from './promptBuilder';
import {
  liveTurnResponseSchema,
  personaSynthesisResponseSchema,
  debriefResponseSchema,
  scoringResponseSchema,
  playbookResponseSchema,
  sessionComparisonResponseSchema,
  parseAndValidate,
  LiveTurnResponse,
} from './outputValidator';
import { createLogger } from '../../config/logger';

const log = createLogger('ai-service');

const FALLBACK_NEUTRAL_RESPONSE: LiveTurnResponse = {
  reply: "Sorry, having trouble responding right now — try sending that again.",
  internal_monologue: 'Something went wrong on my end.',
  monologue_severity: 'neutral',
  state_delta: { interest_delta: 0, trust_delta: 0, confusion_delta: 0, reasoning: 'Validation fallback — no delta applied.' },
  buying_intent_score: 0,
  objection_likelihood_score: 0,
  goal_achieved: null,
  natural_ending: null,
};

interface GenerateBuyerReplyInput {
  workspaceId: string;
  sessionId: string;
  messageId: string;
  personaSnapshot: Record<string, unknown>;
  scenarioType: string;
  pressureModifiers: string[];
  difficultyLevel: string;
  sessionGoal?: { goalType: string; customText?: string } | null;
  boundedHistory: { role: 'user' | 'buyer'; content: string }[];
  summary?: string | null;
  newUserMessage: string;
}

/**
 * The live-turn call. Implements the full validation pipeline:
 * schema + range check → one bounded retry on failure → neutral fallback if
 * still invalid. Every attempt (accepted, retried, or fallen-back) is
 * logged to ai_scoring_evaluations regardless of outcome — this table is
 * the audit trail the whole scoring-integrity story depends on.
 */
export async function generateBuyerReply(
  input: GenerateBuyerReplyInput
): Promise<{ response: LiveTurnResponse; evaluationId: string; isFallback: boolean }> {
  // FIX (HIGH-11): the budget check that used to live here is now inside
  // fallbackChain.ts's callWithFallback, applied uniformly to every AI
  // call type instead of only this one — see that file's comment.
  const { systemPrompt, messages } = buildLiveTurnPrompt({
    personaSnapshot: input.personaSnapshot,
    scenarioType: input.scenarioType,
    pressureModifiers: input.pressureModifiers,
    difficultyLevel: input.difficultyLevel,
    sessionGoal: input.sessionGoal,
    boundedHistory: input.boundedHistory,
    summary: input.summary,
    newUserMessage: input.newUserMessage,
  });

  let validationStatus: 'accepted' | 'rejected_retried' | 'rejected_fallback' = 'accepted';
  let response: LiveTurnResponse;
  let rawFirstAttempt: string | null = null;

  // AUDIT FIX (PS-01): only *validation/parse* failures are retried and
  // eventually replaced by the neutral fallback. Provider outages, budget
  // exhaustion and gateway rejections (ApiError / network errors) escape
  // from callWithFallback untouched so the caller can surface a real 503/429
  // instead of persisting a fabricated buyer line.
  const first = await callWithFallback('live_turn', input.workspaceId, {
    systemPrompt,
    messages,
    temperature: 0.88,
    maxTokens: 700,
  });
  rawFirstAttempt = first.content;
  try {
    response = parseAndValidate(liveTurnResponseSchema, first.content);
  } catch (firstErr) {
    log.warn({ err: firstErr, sessionId: input.sessionId }, 'First live-turn attempt failed validation — retrying once');
    validationStatus = 'rejected_retried';
    const strictSystemPrompt = `${systemPrompt}\n\nSTRICT REMINDER: your previous response failed validation. interest_delta, trust_delta, and confusion_delta MUST each be numbers between -15 and 15. The "reasoning" field MUST be a non-empty string. Return ONLY the exact JSON shape specified — no other text.`;
    const retryResult = await callWithFallback('live_turn', input.workspaceId, {
      systemPrompt: strictSystemPrompt,
      messages,
      temperature: 0.6,
      maxTokens: 700,
    }, { reserve: false });
    try {
      response = parseAndValidate(liveTurnResponseSchema, retryResult.content);
      validationStatus = 'accepted'; // retry succeeded
    } catch (secondErr) {
      log.error({ err: secondErr, sessionId: input.sessionId }, 'Live-turn retry also failed validation — falling back to neutral delta');
      validationStatus = 'rejected_fallback';
      response = FALLBACK_NEUTRAL_RESPONSE;
    }
  }

  // Demo sessions use a synthetic "demo-<uuid>" session ID with no
  // corresponding practice_sessions row (architecture doc §1.2.1 of the
  // blueprint — demo state lives in demo_sessions.messages jsonb, not the
  // normalized tables, until conversion). Skip the evaluation-log FK write
  // in that case; the validation pipeline itself still runs in full.
  const isRealSession = /^[0-9a-f-]{36}$/i.test(input.sessionId);
  let evaluationId = '';
  if (isRealSession) {
    const { data: evaluation } = await supabaseAdmin()
      .from('ai_scoring_evaluations')
      .insert({
        session_id: input.sessionId,
        message_id: input.messageId,
        raw_response: { founder_message: input.newUserMessage, raw: rawFirstAttempt },
        validation_status: validationStatus,
        accepted_delta: validationStatus === 'rejected_fallback' ? null : response.state_delta,
        reasoning: response.state_delta.reasoning,
        prompt_version: CURRENT_PROMPT_VERSION,
      })
      .select('id')
      .single();
    evaluationId = evaluation?.id ?? '';
  }

  return { response, evaluationId, isFallback: validationStatus === 'rejected_fallback' };
}

/**
 * FIX (found during the backend-takeover billing/AI-pipeline review):
 * unlike generateBuyerReply above, this used to throw straight up to the
 * caller on a single validation failure, with no retry at all. That's a
 * reasonable trade-off for the one caller that already has its own
 * retry/recovery story (synthesizePersona.worker.ts — BullMQ retries the
 * whole job up to 3x, and a persisted failure surfaces to the user as an
 * editable "failed" placeholder by design, see persona.service.ts's
 * updatePersona comment). But two OTHER call sites are synchronous,
 * user-facing requests with no retry of their own: demo.service.ts's
 * startDemo (an unauthenticated prospect's very first interaction with
 * the product) and session.service.ts's session-start-without-a-persona
 * path. For those, a single transient validation hiccup was a raw 500
 * with no second chance — worse odds than every other AI call type in
 * the product gets. Added the same bounded reject-and-retry shape
 * generateBuyerReply already uses, scoped to this one function so every
 * caller benefits uniformly (the worker path is unaffected in practice,
 * since BullMQ's retry was already there as a second layer).
 */
export async function generatePersona(input: {
  workspaceId: string;
  practiceProfile: { productDescription: string; targetAudience: string };
  scenarioType: string;
  sourceText?: string;
}) {
  const { systemPrompt, messages } = buildPersonaSynthesisPrompt(input);
  try {
    const result = await callWithFallback('persona_synthesis', input.workspaceId, {
      systemPrompt,
      messages,
      temperature: 0.75,
      maxTokens: 500,
    });
    return parseAndValidate(personaSynthesisResponseSchema, result.content);
  } catch (firstErr) {
    log.warn({ err: firstErr, workspaceId: input.workspaceId }, 'First persona-synthesis attempt failed validation — retrying once');
    const strictSystemPrompt = `${systemPrompt}\n\nSTRICT REMINDER: your previous response failed validation. Return ONLY the exact JSON shape specified — name, role, main_pain, skepticism_about, and hidden_motivations (a non-empty array) are all required. interest_score, trust_score, and confusion_score must each be numbers between 0 and 100. No other text.`;
    const retryResult = await callWithFallback('persona_synthesis', input.workspaceId, {
      systemPrompt: strictSystemPrompt,
      messages,
      temperature: 0.5,
      maxTokens: 500,
    });
    return parseAndValidate(personaSynthesisResponseSchema, retryResult.content);
  }
}

export async function generateDebrief(workspaceId: string, transcript: string, goal?: string) {
  const { systemPrompt, messages } = buildDebriefPrompt(transcript, goal);
  const result = await callWithFallback('debrief', workspaceId, {
    systemPrompt,
    messages,
    temperature: 0.5,
    maxTokens: 400,
  });
  return parseAndValidate(debriefResponseSchema, result.content);
}

export async function generateSkillScores(workspaceId: string, transcript: string) {
  const { systemPrompt, messages } = buildScoringPrompt(transcript);
  const result = await callWithFallback('scoring', workspaceId, {
    systemPrompt,
    messages,
    temperature: 0.3,
    maxTokens: 350,
  });
  return parseAndValidate(scoringResponseSchema, result.content);
}

export async function generatePlaybookContent(
  workspaceId: string,
  context: { personaSnapshot: Record<string, unknown>; bestTranscript: string }
) {
  const { systemPrompt, messages } = buildPlaybookPrompt(context);
  const result = await callWithFallback('playbook', workspaceId, {
    systemPrompt,
    messages,
    temperature: 0.55,
    maxTokens: 800,
  });
  return parseAndValidate(playbookResponseSchema, result.content);
}

export async function generateSessionComparisonSummary(
  workspaceId: string,
  input: Parameters<typeof buildSessionComparisonPrompt>[0]
) {
  const { systemPrompt, messages } = buildSessionComparisonPrompt(input);
  const result = await callWithFallback('session_comparison', workspaceId, {
    systemPrompt,
    messages,
    temperature: 0.6,
    maxTokens: 150,
  });
  return parseAndValidate(sessionComparisonResponseSchema, result.content);
}
