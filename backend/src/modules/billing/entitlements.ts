import { supabaseAdmin } from '../../config/supabase';
import { isPaymentEnforcementEnabled } from '../../config/systemConfig';
import { trackEvent } from '../analytics/analytics.service';
import { ResolvedWorkspace } from '../../middleware/resolveWorkspace';
import { cached, cacheKeys, CACHE_TTL } from '../../config/cache';
import { getLiveSubscription } from './subscriptions.repo';
import { createLogger } from '../../config/logger';

export interface EntitlementResult {
  allowed: boolean;
  reason?: string;
  details?: Record<string, unknown>;
}

interface SubscriptionRow {
  status: string;
  current_period_start: string | null;
  current_period_end: string;
  plan_id: string;
  created_at: string;
}

const PAST_DUE_GRACE_DAYS = 10;
const log = createLogger('entitlements');

/**
 * Resolves the workspace's effective plan, applying the grace-period
 * allowance: `active` and `past_due`-within-grace both count as entitled;
 * `canceled` and `past_due`-beyond-grace fall back to the free plan's limits.
 * This is deliberately not a naive `status === 'active'` check — a transient
 * payment hiccup should not immediately punish a paying customer.
 */
async function resolveEffectivePlan(workspaceId: string) {
  return (await resolveEntitlementContext(workspaceId)).plan;
}

/** UTC start of the calendar month: the usage window for workspaces without a paid period. */
export function utcMonthStart(now = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

/**
 * AUDIT FIX (BL-11): the usage window follows the BILLING period (current_period_start .. current_period_end),
 * not the server-local calendar month; once a period has ended (past_due grace) the next window starts where
 * it ended; with no paid subscription it is the UTC calendar month.
 */
export function usageWindowStart(sub: { current_period_start?: string | null; current_period_end?: string | null } | null, now = new Date()): Date {
  if (sub?.current_period_start) {
    const start = new Date(sub.current_period_start);
    const end = sub.current_period_end ? new Date(sub.current_period_end) : null;
    if (end && now.getTime() >= end.getTime()) return end;
    if (start.getTime() <= now.getTime()) return start;
  }
  return utcMonthStart(now);
}

export async function resolveEntitlementContext(workspaceId: string) {
  // AUDIT FIX (BL-01): only live (active / past_due) subscriptions count. A
  // newer `incomplete` row (a pending checkout) must never shadow them.
  const sub = await getLiveSubscription<SubscriptionRow>(
    workspaceId,
    'status, current_period_start, current_period_end, plan_id, created_at'
  );
  const periodStart = usageWindowStart(sub);

  if (!sub) return { plan: await getFreePlan(), periodStart };
  if (sub.status === 'active') return { plan: await getPlanById(sub.plan_id), periodStart };
  if (sub.status === 'past_due') {
    const periodEnd = new Date(sub.current_period_end).getTime();
    const graceExpiresAt = periodEnd + PAST_DUE_GRACE_DAYS * 24 * 60 * 60 * 1000;
    if (Date.now() < graceExpiresAt) return { plan: await getPlanById(sub.plan_id), periodStart }; // still entitled during grace
  }
  return { plan: await getFreePlan(), periodStart: utcMonthStart() };
}

/**
 * Cached — resolveEffectivePlan() is called on every single entitlement
 * check (session start, playbook generation, persona-from-doc, invites),
 * making this one of the hottest reads in the backend. Same no-app-writer
 * rationale as billing.service.ts's plan caches: `plans` rows are managed
 * outside application code, so a 30-minute TTL with no invalidation call
 * is safe today.
 */
async function getPlanById(planId: string) {
  return cached(cacheKeys.planById(planId), { ttlSeconds: CACHE_TTL.STABLE_MINUTES_30 }, async () => {
    const { data } = await supabaseAdmin().from('plans').select('*').eq('id', planId).single();
    return data;
  });
}

async function getFreePlan() {
  return cached(cacheKeys.planByKey('free'), { ttlSeconds: CACHE_TTL.STABLE_MINUTES_30 }, async () => {
    const { data } = await supabaseAdmin().from('plans').select('*').eq('key', 'free').single();
    return data;
  });
}

/**
 * Shared wrapper implementing the pattern every entitlement function
 * follows: check the global enforcement flag first; if disabled, allow
 * unconditionally and log a `feature_gate_bypassed` event so there's real
 * usage data to decide when to flip enforcement on.
 */
async function withEnforcementCheck(
  gate: string,
  workspace: ResolvedWorkspace,
  check: () => Promise<EntitlementResult>
): Promise<EntitlementResult> {
  // AUDIT FIX (BL-12): the flag read cannot fail an entitlement check. If it cannot be read at all (cache AND
  // database down) the documented default applies — enforcement off, i.e. fail OPEN — and the analytics
  // inserts no longer sit on the hot path.
  let enforcementEnabled: boolean;
  try {
    enforcementEnabled = await isPaymentEnforcementEnabled();
  } catch (err) {
    log.error({ err, gate }, 'ALERT: payment_enforcement_enabled could not be read — failing open');
    enforcementEnabled = false;
  }
  if (!enforcementEnabled) {
    void trackEvent('feature_gate_bypassed', { workspaceId: workspace.id }, { gate });
    return { allowed: true };
  }
  const result = await check();
  if (!result.allowed) {
    void trackEvent('feature_gate_hit', { workspaceId: workspace.id }, { gate, ...result.details });
  }
  return result;
}

/**
 * The session limit that applies to this workspace RIGHT NOW (null = unlimited or not enforced) and the
 * window to count in. createSession hands both to create_active_session, which enforces them atomically.
 */
export async function getSessionQuota(workspaceId: string): Promise<{ limit: number | null; periodStart: Date; planKey?: string }> {
  let enforced = false;
  try {
    enforced = await isPaymentEnforcementEnabled();
  } catch (err) {
    log.error({ err }, 'ALERT: payment_enforcement_enabled could not be read — session quota not enforced');
  }
  const { plan, periodStart } = await resolveEntitlementContext(workspaceId);
  if (!enforced || !plan || plan.session_limit_per_month == null) return { limit: null, periodStart, planKey: plan?.key };
  return { limit: plan.session_limit_per_month, periodStart, planKey: plan.key };
}

export async function canStartSession(workspace: ResolvedWorkspace): Promise<EntitlementResult> {
  return withEnforcementCheck('session_limit', workspace, async () => {
    const { plan, periodStart } = await resolveEntitlementContext(workspace.id);
    if (!plan || plan.session_limit_per_month == null) return { allowed: true };

    // Only sessions that really happened count: active or completed (never pending/abandoned leftovers).
    const { count, error } = await supabaseAdmin()
      .from('practice_sessions')
      .select('id', { count: 'exact', head: true })
      .eq('workspace_id', workspace.id)
      .in('status', ['active', 'completed'])
      .gte('created_at', periodStart.toISOString());
    if (error) throw error;

    if ((count ?? 0) < plan.session_limit_per_month) return { allowed: true };
    return {
      allowed: false,
      reason: 'SESSION_LIMIT_REACHED',
      details: { plan: plan.key, limit: plan.session_limit_per_month },
    };
  });
}

export async function canGeneratePersonaFromDocument(workspace: ResolvedWorkspace): Promise<EntitlementResult> {
  return withEnforcementCheck('persona_from_document', workspace, async () => {
    const plan = await resolveEffectivePlan(workspace.id);
    const features = (plan?.features as Record<string, unknown>) ?? {};
    if (features.persona_from_document === true) return { allowed: true };
    return { allowed: false, reason: 'PERSONA_FROM_DOCUMENT_NOT_INCLUDED', details: { plan: plan?.key } };
  });
}

export async function canGeneratePlaybook(workspace: ResolvedWorkspace): Promise<EntitlementResult> {
  return withEnforcementCheck('playbook_limit', workspace, async () => {
    const plan = await resolveEffectivePlan(workspace.id);
    const features = (plan?.features as Record<string, unknown>) ?? {};
    const limit = features.playbook_limit as number | null | undefined;
    if (limit == null) return { allowed: true }; // unlimited

    const { count } = await supabaseAdmin()
      .from('playbooks')
      .select('id', { count: 'exact', head: true })
      .eq('workspace_id', workspace.id);

    if ((count ?? 0) < limit) return { allowed: true };
    return { allowed: false, reason: 'PLAYBOOK_LIMIT_REACHED', details: { plan: plan?.key, limit } };
  });
}

/**
 * Reserved for Phase 2 (voice mode). Implemented now so shipping voice later
 * is a plan-data/config change, not new plumbing.
 */
export async function canUseVoiceMode(workspace: ResolvedWorkspace): Promise<EntitlementResult> {
  return withEnforcementCheck('voice_mode', workspace, async () => {
    const plan = await resolveEffectivePlan(workspace.id);
    const features = (plan?.features as Record<string, unknown>) ?? {};
    if (features.voice_mode === true) return { allowed: true };
    return { allowed: false, reason: 'VOICE_MODE_NOT_INCLUDED', details: { plan: plan?.key } };
  });
}
