import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeSupabase, FakeCall, FakeResult } from '../helpers/fakeSupabase';

let fake = createFakeSupabase(() => ({ data: null }));
vi.mock('../../src/config/supabase', () => ({ supabaseAdmin: () => fake.client }));
vi.mock('../../src/config/env', () => ({ env: { logLevel: 'silent', isProduction: false, nodeEnv: 'test', defaults: {} } }));
vi.mock('../../src/modules/analytics/analytics.service', () => ({ trackEvent: vi.fn() }));
vi.mock('../../src/config/cache', () => ({
  invalidateTag: vi.fn(), invalidate: vi.fn(),
  cacheKeys: { dashboard: () => 'd' }, cacheTags: { sessionsUserWorkspace: () => 't' },
}));
vi.mock('../../src/lib/redisLock', () => ({
  withRedisLock: async (_k: string, fn: () => Promise<unknown>) => ({ acquired: lockFree, value: lockFree ? await fn() : undefined }),
}));
const getSessionQuota = vi.fn();
vi.mock('../../src/modules/billing/entitlements', () => ({ getSessionQuota: (...a: unknown[]) => getSessionQuota(...a) }));
const enqueue = vi.fn();
vi.mock('../../src/jobs/queues', () => ({ enqueue: (...a: unknown[]) => enqueue(...a) }));
const generateBuyerReply = vi.fn();
vi.mock('../../src/modules/ai/ai.service', () => ({ generateBuyerReply: (...a: unknown[]) => generateBuyerReply(...a), generatePersona: vi.fn() }));

import * as svc from '../../src/modules/practice/session.service';
import { ApiError } from '../../src/lib/apiError';

let lockFree = true;
const SESSION = {
  id: 's1', user_id: 'u1', workspace_id: 'w1', status: 'active', scenario_type: 'cold_open', persona_snapshot: { name: 'B' },
  pressure_modifiers: [], difficulty_level: 'standard', next_sequence_index: 4, persona_id: 'p1',
};
const REPLY = {
  response: {
    reply: 'ok', internal_monologue: 'm', monologue_severity: 'neutral',
    state_delta: { interest_delta: 5, trust_delta: 1, confusion_delta: 0, reasoning: 'r' },
    buying_intent_score: 10, objection_likelihood_score: 20, goal_achieved: null, natural_ending: null,
  },
  evaluationId: 'e1', isFallback: false,
};

function use(overrides: (c: FakeCall) => FakeResult | undefined) {
  fake = createFakeSupabase((c) => {
    const o = overrides(c);
    if (o) return o;
    if (c.table === 'practice_sessions' && c.op === 'select') return { data: SESSION };
    if (c.table === 'session_state_snapshots') return { data: c.single ? { interest: 30, trust: 15, confusion: 0 } : [{ interest: 30 }] };
    if (c.table === 'session_messages') return { data: c.filters.some((f) => f[1] === 'client_message_id') ? null : [{ role: 'user', content: 'earlier' }] };
    if (c.table === 'record_session_turn') return { data: [{ user_message_id: 'um', buyer_message_id: 'bm', buyer_seq: 5 }] };
    return { data: null };
  });
}
const rpcCalls = (name: string) => fake.calls.filter((c) => c.op === 'rpc' && c.table === name);
const input = { sessionId: 's1', workspaceId: 'w1', userId: 'u1', content: 'hi', attachmentUploadIds: [] as string[] };

beforeEach(() => {
  vi.clearAllMocks();
  enqueue.mockReset();
  getSessionQuota.mockReset();
  getSessionQuota.mockResolvedValue({ limit: null, periodStart: new Date('2026-12-01T00:00:00Z'), planKey: 'pro' });
  enqueue.mockResolvedValue(undefined);
  lockFree = true;
  generateBuyerReply.mockResolvedValue(REPLY);
  use(() => undefined);
});

describe('sendMessage (PS-01, PS-03, PS-04, PS-07)', () => {
  it('writes nothing when the AI is unavailable', async () => {
    generateBuyerReply.mockRejectedValueOnce(ApiError.aiUnavailable());
    await expect(svc.sendMessage(input)).rejects.toMatchObject({ code: 'AI_UNAVAILABLE' });
    expect(fake.calls.filter((c) => c.op !== 'select' && c.op !== 'rpc')).toHaveLength(0);
    expect(rpcCalls('record_session_turn')).toHaveLength(0);
  });

  it('does not persist the neutral fallback reply as a buyer message', async () => {
    generateBuyerReply.mockResolvedValueOnce({ ...REPLY, isFallback: true });
    await expect(svc.sendMessage(input)).rejects.toMatchObject({ code: 'AI_UNAVAILABLE' });
    expect(rpcCalls('record_session_turn')).toHaveLength(0);
  });

  it('answers 409 TURN_IN_PROGRESS when another turn holds the session lock', async () => {
    lockFree = false;
    await expect(svc.sendMessage(input)).rejects.toMatchObject({ status: 409, code: 'TURN_IN_PROGRESS' });
    expect(generateBuyerReply).not.toHaveBeenCalled();
  });

  it('persists the whole turn through one RPC, after generating the reply, with the expected sequence', async () => {
    const out = await svc.sendMessage({ ...input, clientMessageId: 'cid' });
    const [rpc] = rpcCalls('record_session_turn');
    expect((rpc.payload as any).p_expected_next_seq).toBe(4);
    expect((rpc.payload as any).p_client_message_id).toBe('cid');
    expect((rpc.payload as any).p_user_content).toBe('hi');
    expect(out.message_ids).toEqual([(rpc.payload as any).p_user_message_id, 'bm']);
    // the evaluation was keyed to the same id the user message is saved under
    expect(generateBuyerReply.mock.calls[0][0].messageId).toBe((rpc.payload as any).p_user_message_id);
    // the new message is not part of the history sent to the model (appears once, in newUserMessage)
    expect(generateBuyerReply.mock.calls[0][0].newUserMessage).toBe('hi');
    expect(fake.calls.some((c) => c.table === 'session_messages' && c.op === 'insert')).toBe(false);
  });

  it('maps a stale-transcript RPC error to 409 and an ended session to 409', async () => {
    use((c) => (c.table === 'record_session_turn' ? { error: { message: 'TURN_CONFLICT' } } : undefined));
    await expect(svc.sendMessage(input)).rejects.toMatchObject({ status: 409, code: 'TURN_IN_PROGRESS' });
    use((c) => (c.table === 'record_session_turn' ? { error: { message: 'SESSION_NOT_ACTIVE' } } : undefined));
    await expect(svc.sendMessage(input)).rejects.toMatchObject({ status: 409 });
  });

  it('replays a turn already persisted under the same client message id (PS-14)', async () => {
    use((c) => {
      if (c.table === 'session_messages' && c.filters.some((f) => f[1] === 'client_message_id')) return { data: { id: 'um', sequence_index: 2 } };
      if (c.table === 'session_messages') return { data: { id: 'bm', content: 'stored reply' } };
      if (c.table === 'session_state_snapshots') return { data: { interest: 40, trust: 20, confusion: 1 } };
      return undefined;
    });
    const out: any = await svc.sendMessage({ ...input, clientMessageId: 'cid' });
    expect(out.replayed).toBe(true);
    expect(out.reply).toBe('stored reply');
    expect(generateBuyerReply).not.toHaveBeenCalled();
  });

  it('a queue outage after the turn is saved does not fail the request', async () => {
    enqueue.mockRejectedValue(new Error('redis down'));
    await expect(svc.sendMessage(input)).resolves.toMatchObject({ reply: 'ok' });
  });

  it('rejects attachments that do not belong to the caller (PS-10)', async () => {
    use((c) => (c.table === 'uploads' ? { data: [] } : undefined));
    await expect(svc.sendMessage({ ...input, attachmentUploadIds: ['a1b2c3d4-0000-4000-8000-000000000000'] })).rejects.toMatchObject({ status: 400 });
    expect(generateBuyerReply).not.toHaveBeenCalled();
  });
});

describe('endSession (PS-05)', () => {
  it('only the caller that flips the status enqueues jobs', async () => {
    use((c) => (c.table === 'practice_sessions' && c.op === 'update' ? { data: { id: 's1' } } : undefined));
    expect(await svc.endSession('s1', 'w1', 'u1')).toEqual({ already_completed: false });
    expect(enqueue).toHaveBeenCalledWith('ai-derivative', 'generate_debrief', expect.anything(), { idempotencyKey: 'debrief:s1' });
    enqueue.mockClear();

    use((c) => (c.table === 'practice_sessions' && c.op === 'update' ? { data: null } : undefined));
    expect(await svc.endSession('s1', 'w1', 'u1')).toEqual({ already_completed: true });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('does not fail if the queue is down; the sweeper picks the session up', async () => {
    enqueue.mockRejectedValue(new Error('redis down'));
    use((c) => (c.table === 'practice_sessions' && c.op === 'update' ? { data: { id: 's1' } } : undefined));
    await expect(svc.endSession('s1', 'w1', 'u1')).resolves.toEqual({ already_completed: false });
  });
});

describe('retrySession (PS-11)', () => {
  it('creates the retry in one RPC carrying difficulty, goal, persona snapshot and the original id', async () => {
    use((c) => {
      if (c.table === 'practice_sessions' && c.op === 'select') return { data: { ...SESSION, status: 'completed', difficulty_level: 'advanced', pressure_modifiers: ['rushed_impatient'] } };
      if (c.table === 'session_goals') return { data: { goal_type: 'book_meeting', custom_text: null } };
      if (c.table === 'create_active_session') return { data: 'new-id' };
      return undefined;
    });
    await svc.retrySession('s1', 'w1', 'u1');
    const [rpc] = rpcCalls('create_active_session');
    expect(rpc.payload).toMatchObject({
      p_retry_of_session_id: 's1', p_difficulty: 'advanced', p_goal_type: 'book_meeting',
      p_pressure_modifiers: ['rushed_impatient'], p_persona_id: 'p1', p_persona_snapshot: { name: 'B' },
    });
  });
});

describe('session quota is enforced inside create_active_session (BL-11)', () => {
  it('passes the plan limit and billing-window start to the RPC', async () => {
    getSessionQuota.mockResolvedValue({ limit: 4, periodStart: new Date('2026-12-01T00:00:00Z'), planKey: 'free' });
    use((c) => {
      if (c.table === 'practice_sessions' && c.op === 'select') return { data: { ...SESSION, status: 'completed' } };
      if (c.table === 'create_active_session') return { data: 'new-id' };
      return undefined;
    });
    await svc.retrySession('s1', 'w1', 'u1');
    const [rpc] = rpcCalls('create_active_session');
    expect(rpc.payload).toMatchObject({ p_session_limit: 4, p_period_start: '2026-12-01T00:00:00.000Z' });
  });

  it('turns SESSION_LIMIT_REACHED from the database into a feature-gate error', async () => {
    getSessionQuota.mockResolvedValue({ limit: 4, periodStart: new Date('2026-12-01T00:00:00Z'), planKey: 'free' });
    use((c) => {
      if (c.table === 'practice_sessions' && c.op === 'select') return { data: { ...SESSION, status: 'completed' } };
      if (c.table === 'create_active_session') return { data: null, error: { message: 'SESSION_LIMIT_REACHED', code: 'P0001' } };
      return undefined;
    });
    await expect(svc.retrySession('s1', 'w1', 'u1')).rejects.toMatchObject({ status: 402, code: 'SESSION_LIMIT_REACHED' });
  });
});
