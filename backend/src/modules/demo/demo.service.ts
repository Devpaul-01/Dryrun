import { randomBytes, createHash } from 'crypto';
import { supabaseAdmin } from '../../config/supabase';
import { redisApi } from '../../config/redis';
import { ApiError } from '../../lib/apiError';
import { env } from '../../config/env';
import { enqueue } from '../../jobs/queues';
import { createLogger } from '../../config/logger';
import { generatePersona, generateBuyerReply } from '../ai/ai.service';
import { trackEvent } from '../analytics/analytics.service';
import * as authService from '../auth/auth.service';

const logger = createLogger('demo');
const DEMO_MESSAGE_CAP = 8;
const DEMO_RETENTION_HOURS = 48;
const DEMO_CONVERTED_RETENTION_DAYS = 7;

const DEMO_PRESETS: Record<string, { productDescription: string; targetAudience: string; scenarioType: string }> = {
  saas: { productDescription: 'A project management tool for small teams', targetAudience: 'busy operations managers', scenarioType: 'cold_open' },
  services: { productDescription: 'Freelance marketing consulting', targetAudience: 'small business owners', scenarioType: 'cold_open' },
  physical_product: { productDescription: 'A subscription box of specialty coffee', targetAudience: 'coffee enthusiasts', scenarioType: 'cold_open' },
};

function hashIp(ip: string): string {
  return createHash('sha256').update(ip).digest('hex');
}

/** IPv6 clients hold whole /64s, so key them by prefix; otherwise rotating the host bits bypasses per-IP limits. */
export function ipKey(ip: string): string {
  if (!ip.includes(':')) return ip;
  const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (mapped) return mapped[1];
  const groups = ip.split('::')[0].split(':').slice(0, 4);
  while (groups.length < 4) groups.push('0');
  return groups.join(':');
}

const DAY_SECONDS = 24 * 60 * 60;
const today = () => new Date().toISOString().slice(0, 10);

/**
 * Reserves one unit of a daily counter, returning a function that gives it
 * back. Slots are taken up-front (so concurrent requests cannot overshoot)
 * and released when the demo could not actually be created (DM-02).
 */
async function takeSlot(key: string, limit: number): Promise<(() => Promise<void>) | null> {
  const redis = redisApi();
  const count = await redis.incr(key);
  if (count === 1) await redis.expire(key, DAY_SECONDS + 3600);
  if (count > limit) {
    await redis.decr(key);
    return null;
  }
  return async () => {
    await redis.decr(key).catch(() => undefined);
  };
}

export async function startDemo(ip: string, fingerprint: string, category: string) {
  const ipHash = hashIp(ipKey(ip));
  const fingerprintHash = createHash('sha256').update(fingerprint).digest('hex');

  // Global ceiling first (kill switch: set DEMO_GLOBAL_STARTS_PER_DAY=0), then per-IP, then per-fingerprint.
  const releases: Array<() => Promise<void>> = [];
  const refundAll = async () => {
    await Promise.all(releases.map((r) => r()));
  };
  const take = async (key: string, limit: number, message: string, status: 'rate' | 'unavailable') => {
    const release = await takeSlot(key, limit);
    if (!release) {
      await refundAll();
      throw status === 'rate' ? ApiError.rateLimited(message) : new ApiError(503, 'DEMO_UNAVAILABLE', message);
    }
    releases.push(release);
  };
  await take(`demo-global:${today()}`, env.defaults.demoGlobalStartsPerDay, 'Demos are very busy right now — create a free account to keep going.', 'unavailable');
  await take(`demo-abuse:ip:${ipHash}:${today()}`, env.defaults.demoStartsPerIpPerDay, "You've already tried a demo today — create a free account to keep going.", 'rate');
  await take(`demo-abuse:fp:${fingerprintHash}:${today()}`, env.defaults.demoStartsPerFingerprintPerDay, "You've already tried a demo today — create a free account to keep going.", 'rate');

  try {
    const preset = DEMO_PRESETS[category] ?? DEMO_PRESETS.saas;
    const persona = await generatePersona({
      workspaceId: 'demo', // demo calls are not workspace-billed; spend is bounded by the global demo counters above
      practiceProfile: { productDescription: preset.productDescription, targetAudience: preset.targetAudience },
      scenarioType: preset.scenarioType,
    });

    const token = randomBytes(24).toString('base64url');
    const { data: demoSession, error } = await supabaseAdmin()
      .from('demo_sessions')
      .insert({
        demo_token_hash: hashToken(token),
        ip_hash: ipHash,
        fingerprint_hash: fingerprintHash,
        category,
        persona_snapshot: persona,
        messages: [],
        expires_at: new Date(Date.now() + DEMO_RETENTION_HOURS * 60 * 60 * 1000).toISOString(),
      })
      .select('id')
      .single();
    if (error || !demoSession) throw ApiError.internal('Failed to start demo.');

    await trackEvent('demo_started', {}, { category });
    return { token, persona, scenario_type: preset.scenarioType };
  } catch (err) {
    // The visitor never got a demo — give their slots back.
    await refundAll();
    throw err;
  }
}

function hashToken(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

async function getDemoSession(token: string) {
  const { data, error } = await supabaseAdmin()
    .from('demo_sessions')
    .select('*')
    .eq('demo_token_hash', hashToken(token))
    .single();
  if (error || !data) throw ApiError.notFound('Demo session not found or has expired.');
  if (new Date(data.expires_at).getTime() < Date.now()) throw ApiError.notFound('This demo session has expired.');
  return data;
}

export async function sendDemoMessage(token: string, content: string) {
  // Cheap existence/expiry check first so unknown tokens never touch the counters.
  await getDemoSession(token);

  // Global daily message ceiling across all demos (DM-01 kill switch / spend cap).
  const releaseGlobal = await takeSlot(`demo-global-messages:${today()}`, env.defaults.demoGlobalMessagesPerDay);
  if (!releaseGlobal) {
    throw new ApiError(503, 'DEMO_UNAVAILABLE', 'Demos are very busy right now — create a free account to keep practicing.');
  }

  // Atomic check-and-increment of the per-demo cap, taken BEFORE the AI call.
  const { data: claimed, error: claimError } = await supabaseAdmin().rpc('claim_demo_message', {
    p_token_hash: hashToken(token),
    p_cap: DEMO_MESSAGE_CAP,
  });
  const claim = Array.isArray(claimed) ? claimed[0] : claimed;
  if (claimError || !claim) {
    await releaseGlobal();
    if (claimError) throw ApiError.internal();
    throw ApiError.forbidden('Demo message limit reached. Create a free account to keep practicing.');
  }

  const messages = (claim.messages as any[]) ?? [];
  const history = messages.map((m) => ({ role: m.role as 'user' | 'buyer', content: m.content }));

  let response;
  try {
    ({ response } = await generateBuyerReply({
      workspaceId: 'demo',
      sessionId: `demo-${claim.id}`,
      messageId: `demo-msg-${messages.length}`,
      personaSnapshot: claim.persona_snapshot,
      scenarioType: 'cold_open',
      pressureModifiers: [],
      difficultyLevel: 'beginner',
      boundedHistory: history,
      newUserMessage: content,
    }));
  } catch (err) {
    // The visitor got no reply, so neither the message nor the global slot is spent.
    await supabaseAdmin().rpc('release_demo_message', { p_demo_id: claim.id });
    await releaseGlobal();
    throw err;
  }

  const { error: appendError } = await supabaseAdmin().rpc('append_demo_turn', {
    p_demo_id: claim.id,
    p_user_content: content,
    p_buyer_content: response.reply,
    p_monologue: response.internal_monologue ?? null,
  });
  if (appendError) logger.error({ err: appendError, demoId: claim.id }, 'Failed to append demo turn');
  await trackEvent('demo_message_sent', {}, {});

  return { reply: response.reply, messages_remaining: Math.max(0, DEMO_MESSAGE_CAP - claim.user_message_count) };
}

export async function endDemo(token: string) {
  await getDemoSession(token);
  await trackEvent('demo_completed', {}, {});
  return { success: true };
}

export async function getDemoReplay(token: string) {
  const demo = await getDemoSession(token);
  return { messages: demo.messages, persona: demo.persona_snapshot };
}

/**
 * Migrates the demo transcript/persona into the newly created user's real
 * tables and pre-fills Instant Setup from the demo's category — removing
 * the redundant "start from a blank form" friction at exactly the moment a
 * just-converted, high-motivation user is most likely to drop off.
 *
 * AUDIT FIX (DM-03): the token is claimed atomically before any account is
 * created (one demo → at most one account), the import runs as a single
 * database transaction, a failure releases the claim, and the imported
 * transcript gets a debrief/score job like any completed session.
 */
export async function convertDemo(token: string, email: string, password: string) {
  await getDemoSession(token);

  const { data: claimed, error: claimError } = await supabaseAdmin().rpc('claim_demo_conversion', {
    p_token_hash: hashToken(token),
  });
  const demo = Array.isArray(claimed) ? claimed[0] : claimed;
  if (claimError) throw ApiError.internal();
  if (!demo) throw ApiError.conflict('This demo has already been used to create an account.');

  let userId: string | undefined;
  try {
    ({ userId } = await authService.signup(email, password));

    const { data: user } = await supabaseAdmin().from('users').select('current_workspace_id').eq('id', userId).single();
    const workspaceId = user!.current_workspace_id!;

    // Pre-fill Instant Setup from the demo's real preset (not placeholder text).
    const preset = DEMO_PRESETS[demo.category] ?? DEMO_PRESETS.saas;
    const { error: profileError } = await supabaseAdmin().from('practice_profiles').upsert(
      {
        user_id: userId,
        workspace_id: workspaceId,
        product_description: preset.productDescription,
        target_audience: preset.targetAudience,
      },
      { onConflict: 'user_id,workspace_id' }
    );
    if (profileError) logger.warn({ err: profileError, userId }, 'Failed to pre-fill practice profile from demo');

    const { data: sessionId, error: importError } = await supabaseAdmin().rpc('import_demo_session', {
      p_demo_id: demo.id,
      p_user_id: userId,
      p_workspace_id: workspaceId,
      p_converted_retention: `${DEMO_CONVERTED_RETENTION_DAYS} days`,
    });
    if (importError || !sessionId) throw importError ?? new Error('import_demo_session returned no session');

    await enqueue('ai-derivative', 'generate_debrief', { sessionId, workspaceId }, { idempotencyKey: `debrief:${sessionId}` }).catch((err) =>
      logger.warn({ err, sessionId }, 'Failed to enqueue debrief for imported demo session')
    );
    await enqueue('ai-derivative', 'score_session_skills', { sessionId, workspaceId }, { idempotencyKey: `score:${sessionId}` }).catch((err) =>
      logger.warn({ err, sessionId }, 'Failed to enqueue scoring for imported demo session')
    );

    await trackEvent('demo_converted', { userId, workspaceId }, {});
    return { userId, workspaceId, sessionId: sessionId as string };
  } catch (err) {
    // Nothing was imported (the import is one transaction); let the visitor retry the same token.
    await supabaseAdmin().rpc('release_demo_conversion', { p_demo_id: demo.id });
    throw err;
  }
}
