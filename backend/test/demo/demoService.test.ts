import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeSupabase, FakeCall } from '../helpers/fakeSupabase';

let fake = createFakeSupabase(() => ({ data: null }));
vi.mock('../../src/config/supabase', () => ({ supabaseAdmin: () => fake.client }));
vi.mock('../../src/config/env', () => ({
  env: {
    logLevel: 'silent', isProduction: false, nodeEnv: 'test',
    defaults: { demoStartsPerIpPerDay: 2, demoStartsPerFingerprintPerDay: 2, demoGlobalStartsPerDay: 100, demoGlobalMessagesPerDay: 100 },
  },
}));
vi.mock('../../src/modules/analytics/analytics.service', () => ({ trackEvent: vi.fn() }));
vi.mock('../../src/jobs/queues', () => ({ enqueue: vi.fn() }));
vi.mock('../../src/modules/auth/auth.service', () => ({ signup: vi.fn() }));

const counters = new Map<string, number>();
vi.mock('../../src/config/redis', () => ({
  redisConnection: () => ({
    incr: async (k: string) => counters.set(k, (counters.get(k) ?? 0) + 1).get(k),
    decr: async (k: string) => counters.set(k, (counters.get(k) ?? 0) - 1).get(k),
    expire: async () => 1,
  }),
}));

const generatePersona = vi.fn();
const generateBuyerReply = vi.fn();
vi.mock('../../src/modules/ai/ai.service', () => ({
  generatePersona: (...a: unknown[]) => generatePersona(...a),
  generateBuyerReply: (...a: unknown[]) => generateBuyerReply(...a),
}));

import { ipKey, sendDemoMessage, startDemo } from '../../src/modules/demo/demo.service';
import { ApiError } from '../../src/lib/apiError';

beforeEach(() => {
  vi.clearAllMocks();
  counters.clear();
  generatePersona.mockResolvedValue({ name: 'Dana' });
  fake = createFakeSupabase((c: FakeCall) => (c.table === 'demo_sessions' && c.op === 'insert' ? { data: { id: 'd1' } } : { data: null }));
});

describe('ipKey', () => {
  it('collapses IPv6 hosts to their /64 and unwraps mapped IPv4', () => {
    expect(ipKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd')).toBe(ipKey('2001:db8:1:2::1'));
    expect(ipKey('::ffff:203.0.113.9')).toBe('203.0.113.9');
    expect(ipKey('203.0.113.9')).toBe('203.0.113.9');
  });
});

describe('startDemo slots (DM-01/DM-02)', () => {
  it('does not consume the visitor\'s daily slot when persona generation fails', async () => {
    generatePersona.mockRejectedValueOnce(new Error('ai down'));
    await expect(startDemo('1.1.1.1', 'fingerprint-1', 'saas')).rejects.toThrow('ai down');
    // slot refunded: two further successful demos still fit under the per-IP limit of 2
    await startDemo('1.1.1.1', 'fingerprint-1', 'saas');
    await startDemo('1.1.1.1', 'fingerprint-1', 'saas');
    await expect(startDemo('1.1.1.1', 'fingerprint-1', 'saas')).rejects.toMatchObject({ status: 429 });
  });

  it('refunds earlier slots when a later limit trips', async () => {
    await startDemo('2.2.2.2', 'fp-aaaaaaaa', 'saas');
    await startDemo('3.3.3.3', 'fp-aaaaaaaa', 'saas');
    await expect(startDemo('4.4.4.4', 'fp-aaaaaaaa', 'saas')).rejects.toMatchObject({ status: 429 });
    const global = [...counters.entries()].find(([k]) => k.startsWith('demo-global:'))![1];
    expect(global).toBe(2);
  });
});

describe('sendDemoMessage (DM-01)', () => {
  const claim = { id: 'd1', persona_snapshot: {}, messages: [], user_message_count: 3 };

  it('releases the claimed message and global slot when the AI call fails', async () => {
    fake = createFakeSupabase((c: FakeCall) => {
      if (c.table === 'claim_demo_message') return { data: [claim] };
      if (c.table === 'demo_sessions') return { data: { expires_at: new Date(Date.now() + 1e6).toISOString() } };
      return { data: null };
    });
    generateBuyerReply.mockRejectedValueOnce(new Error('boom'));
    await expect(sendDemoMessage('tok', 'hi')).rejects.toThrow('boom');
    expect(fake.calls.some((c) => c.table === 'release_demo_message')).toBe(true);
    expect([...counters.values()].every((v) => v === 0)).toBe(true);
  });

  it('answers 403 when the atomic claim yields no row (cap reached) without calling the AI', async () => {
    fake = createFakeSupabase((c: FakeCall) => {
      if (c.table === 'claim_demo_message') return { data: [] };
      if (c.table === 'demo_sessions') return { data: { expires_at: new Date(Date.now() + 1e6).toISOString() } };
      return { data: null };
    });
    await expect(sendDemoMessage('tok', 'hi')).rejects.toBeInstanceOf(ApiError);
    expect(generateBuyerReply).not.toHaveBeenCalled();
  });

  it('returns remaining messages from the claimed counter', async () => {
    fake = createFakeSupabase((c: FakeCall) => {
      if (c.table === 'claim_demo_message') return { data: [claim] };
      if (c.table === 'demo_sessions') return { data: { expires_at: new Date(Date.now() + 1e6).toISOString() } };
      return { data: null };
    });
    generateBuyerReply.mockResolvedValueOnce({ response: { reply: 'yo', internal_monologue: 'm' } });
    expect(await sendDemoMessage('tok', 'hi')).toEqual({ reply: 'yo', messages_remaining: 5 });
  });
});
