import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UnrecoverableError } from 'bullmq';
import { createFakeSupabase, FakeCall, FakeResult } from '../helpers/fakeSupabase';

let fake = createFakeSupabase(() => ({ data: null }));
vi.mock('../../src/config/supabase', () => ({ supabaseAdmin: () => fake.client }));
vi.mock('../../src/config/env', () => ({ env: { logLevel: 'silent', isProduction: false, nodeEnv: 'test' } }));
const generateDebrief = vi.fn();
const generateSkillScores = vi.fn();
vi.mock('../../src/modules/ai/ai.service', () => ({
  generateDebrief: (...a: unknown[]) => generateDebrief(...a),
  generateSkillScores: (...a: unknown[]) => generateSkillScores(...a),
  generateSessionComparisonSummary: vi.fn(),
}));
vi.mock('../../src/config/cache', () => ({ invalidate: vi.fn(), cacheKeys: { skillTrend: () => 'k' } }));
const publishStatus = vi.fn();
vi.mock('../../src/realtime/channels', () => ({ publishStatus: (...a: unknown[]) => publishStatus(...a) }));
const notify = vi.fn();
vi.mock('../../src/modules/notifications/notifications.service', () => ({ notify: (...a: unknown[]) => notify(...a) }));
const enqueue = vi.fn();
vi.mock('../../src/jobs/queues', () => ({ enqueue: (...a: unknown[]) => enqueue(...a) }));
vi.mock('../../src/modules/coaching/badges.service', () => ({ checkAndAwardBadges: vi.fn() }));

import { runDebriefGeneration } from '../../src/modules/coaching/debrief.service';
import { runSkillScoring, recomputeSkillTrendForUser } from '../../src/modules/coaching/scoring.service';
import { formatTranscript, MAX_TRANSCRIPT_CHARS } from '../../src/modules/coaching/transcript';
import { generateDebriefHandler } from '../../src/jobs/workers/generateDebrief.worker';
import { scoreSessionSkillsHandler } from '../../src/jobs/workers/scoreSessionSkills.worker';
import { dispatchJob } from '../../src/jobs/dispatch';
import { recomputeCurriculum } from '../../src/modules/coaching/curriculum.service';

const use = (r: (c: FakeCall) => FakeResult | undefined) => {
  fake = createFakeSupabase((c) => r(c) ?? { data: null });
};
const SCORES = { clarity: 70, value: 70, discovery: 70, objection_handling: 70, brevity: 70, cta_strength: 70, weakest_axis: 'brevity', strongest_axis: 'clarity' };
const DEBRIEF = { strength: 's', improvement: 'i', coachable_moment: 'c' };
const msgs = [{ role: 'user', content: 'hi' }, { role: 'buyer', content: 'hello' }];

beforeEach(() => {
  vi.clearAllMocks();
  generateDebrief.mockResolvedValue(DEBRIEF);
  generateSkillScores.mockResolvedValue(SCORES);
  use(() => undefined);
});

describe('debrief generation (JC-02, JC-04)', () => {
  const base = (existing: unknown, writeError?: unknown) => (c: FakeCall): FakeResult | undefined => {
    if (c.table === 'session_debriefs' && c.op === 'select') return { data: existing };
    if (c.table === 'session_debriefs' && c.op === 'upsert') return { error: writeError };
    if (c.table === 'session_messages') return { data: msgs };
    return undefined;
  };

  it('skips the AI call when the debrief already exists', async () => {
    use(base({ session_id: 's1' }));
    await runDebriefGeneration('s1', 'w1');
    expect(generateDebrief).not.toHaveBeenCalled();
  });

  it('generates and saves when there is none', async () => {
    use(base(null));
    await runDebriefGeneration('s1', 'w1');
    expect(generateDebrief).toHaveBeenCalledTimes(1);
    expect(fake.calls.some((c) => c.table === 'session_debriefs' && c.op === 'upsert')).toBe(true);
  });

  it('throws when the write fails, and the handler never publishes debrief_ready', async () => {
    use(base(null, { message: 'db down' }));
    await expect(generateDebriefHandler({ data: { sessionId: 's1', workspaceId: 'w1' } } as any)).rejects.toThrow(/saving the debrief failed/);
    expect(publishStatus).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it('publishes ready and pushes with a per-session dedupe key', async () => {
    use((c) => {
      if (c.table === 'practice_sessions') return { data: { user_id: 'u1' } };
      if (c.table === 'notification_preferences') return { data: { async_ready_push_enabled: true } };
      return base(null)(c);
    });
    await generateDebriefHandler({ data: { sessionId: 's1', workspaceId: 'w1' } } as any);
    expect(publishStatus).toHaveBeenCalledWith('session', 's1', 'debrief_ready', { sessionId: 's1' });
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ dedupeKey: 'debrief_ready:s1' }));
  });
});

describe('skill scoring (JC-02, JC-04)', () => {
  const base = (existing: unknown, writeError?: unknown) => (c: FakeCall): FakeResult | undefined => {
    if (c.table === 'session_skill_scores' && c.op === 'select') return { data: existing };
    if (c.table === 'session_skill_scores' && c.op === 'upsert') return { error: writeError };
    if (c.table === 'session_messages') return { data: msgs };
    if (c.table === 'practice_sessions') return { data: { user_id: 'u1', scenario_type: 'cold_open', retry_of_session_id: null } };
    return undefined;
  };

  it('skips the AI call when scores exist', async () => {
    use(base({ session_id: 's1' }));
    await runSkillScoring('s1', 'w1');
    expect(generateSkillScores).not.toHaveBeenCalled();
  });

  it('throws on a failed write and does not publish scoring_ready or enqueue follow-ups', async () => {
    use(base(null, { message: 'boom' }));
    await expect(scoreSessionSkillsHandler({ data: { sessionId: 's1', workspaceId: 'w1' } } as any)).rejects.toThrow(/saving skill scores failed/);
    expect(publishStatus).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('enqueues follow-ups with per-session idempotency keys', async () => {
    use(base(null));
    await scoreSessionSkillsHandler({ data: { sessionId: 's1', workspaceId: 'w1' } } as any);
    expect(enqueue).toHaveBeenCalledWith('ai-derivative', 'recompute_skill_trend', expect.anything(), { idempotencyKey: 'trend:s1' });
    expect(enqueue).toHaveBeenCalledWith('ai-derivative', 'recompute_curriculum', expect.anything(), { idempotencyKey: 'curriculum:s1' });
  });

  it('trend recompute is one RPC and surfaces its failure', async () => {
    use((c) => (c.table === 'recompute_user_skill_trend' ? { error: { message: 'x' } } : undefined));
    await expect(recomputeSkillTrendForUser('u1', 'w1')).rejects.toThrow(/skill trend failed/);
    expect(fake.calls.filter((c) => c.op === 'rpc')).toHaveLength(1);
  });
});

describe('formatTranscript (JC-05)', () => {
  it('formats roles and drops empty rows', () => {
    expect(formatTranscript([{ role: 'user', content: 'a' }, { role: 'buyer', content: '  ' }, { role: 'buyer', content: 'b' }])).toBe('Founder: a\nProspect: b');
  });
  it('caps a single huge message', () => {
    const out = formatTranscript([{ role: 'user', content: 'x'.repeat(50_000) }]);
    expect(out.length).toBeLessThan(2_200);
    expect(out).toContain('[message truncated]');
  });
  it('keeps the opening and the close of a long conversation and marks the gap', () => {
    const many = Array.from({ length: 400 }, (_, i) => ({ role: i % 2 ? 'buyer' : 'user', content: `message-${i} ${'y'.repeat(150)}` }));
    const out = formatTranscript(many);
    expect(out.length).toBeLessThanOrEqual(MAX_TRANSCRIPT_CHARS);
    expect(out).toContain('message-0 ');
    expect(out).toContain('message-399 ');
    expect(out).toContain('middle of the conversation omitted');
    expect(out).not.toContain('message-200 ');
  });
  it('leaves short transcripts untouched', () => {
    const out = formatTranscript(msgs);
    expect(out).toBe('Founder: hi\nProspect: hello');
  });
});

describe('dispatchJob (JC-04)', () => {
  it('fails an unknown job name permanently instead of completing silently', async () => {
    await expect(dispatchJob({}, 'maintenance', { name: 'typo_job' } as any)).rejects.toBeInstanceOf(UnrecoverableError);
    await expect(dispatchJob({}, 'maintenance', { name: 'constructor' } as any)).rejects.toBeInstanceOf(UnrecoverableError);
  });
  it('runs the handler and lets its errors propagate for retry', async () => {
    const ok = vi.fn().mockResolvedValue(undefined);
    await dispatchJob({ a: ok }, 'q', { name: 'a', id: '1' } as any);
    expect(ok).toHaveBeenCalled();
    await expect(dispatchJob({ a: async () => { throw new Error('transient'); } }, 'q', { name: 'a' } as any)).rejects.toThrow('transient');
  });
});

describe('recomputeCurriculum (JC-04)', () => {
  it('replaces the plan through one RPC and throws when it fails', async () => {
    use((c) => {
      if (c.table === 'session_skill_scores') return { data: [{ clarity: 50, value: 60, discovery: 70, objection_handling: 80, brevity: 90, cta_strength: 75, practice_sessions: { scenario_type: 'cold_open' } }] };
      if (c.table === 'replace_curriculum_plan') return { data: 'plan-1' };
      return undefined;
    });
    await recomputeCurriculum('u1', 'w1');
    const rpc = fake.calls.filter((c) => c.op === 'rpc');
    expect(rpc).toHaveLength(1);
    expect(rpc[0].payload).toMatchObject({ p_weakness: 'clarity' });
    expect(fake.calls.some((c) => c.table === 'curriculum_plans')).toBe(false);

    use((c) => (c.table === 'session_skill_scores' ? { data: [{ clarity: 50, value: 60, discovery: 70, objection_handling: 80, brevity: 90, cta_strength: 75, practice_sessions: { scenario_type: 'cold_open' } }] } : c.table === 'replace_curriculum_plan' ? { error: { message: 'boom' } } : undefined));
    await expect(recomputeCurriculum('u1', 'w1')).rejects.toThrow(/replacing the curriculum plan failed/);
  });
  it('throws when recent scores cannot be loaded', async () => {
    use((c) => (c.table === 'session_skill_scores' ? { error: { message: 'down' } } : undefined));
    await expect(recomputeCurriculum('u1', 'w1')).rejects.toThrow(/loading recent scores failed/);
  });
});
