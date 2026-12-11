import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import Redis from 'ioredis';
import { hasTestRedis, REDIS_TEST_URL } from '../helpers/testRedis';

// Real BullMQ against real Redis: the unit tests elsewhere mock `enqueue`, which
// is exactly how "Custom Id cannot contain :" (every debrief/score/renewal job
// silently failing to enqueue) went unnoticed.
const connections: Redis[] = [];
vi.mock('../../src/config/redis', () => ({
  redisConnection: () => {
    const c = new Redis(REDIS_TEST_URL as string, { maxRetriesPerRequest: null });
    connections.push(c);
    return c;
  },
}));
vi.mock('../../src/config/logger', () => ({ createLogger: () => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() }) }));

import { enqueue, getQueue, toJobId } from '../../src/jobs/queues';

describe('toJobId', () => {
  it('removes every ":" and keeps distinct keys distinct', () => {
    const keys = ['debrief:s1', 'summarize:s1:4', 'debrief%3As1', 'renewal-dunning:sub:1700000000'];
    const ids = keys.map(toJobId);
    for (const id of ids) expect(id).not.toContain(':');
    expect(new Set(ids).size).toBe(keys.length);
  });
});

describe.skipIf(!hasTestRedis)('enqueue with real BullMQ', () => {
  const queue = () => getQueue('ai-derivative');

  beforeAll(async () => {
    await queue().obliterate({ force: true });
  });
  afterAll(async () => {
    await queue().obliterate({ force: true });
    await queue().close();
    await Promise.all(connections.map((c) => c.quit().catch(() => undefined)));
  });

  it('accepts the colon-separated idempotency keys used by callers', async () => {
    await expect(enqueue('ai-derivative', 'generate_debrief', { sessionId: 's1' }, { idempotencyKey: 'debrief:s1' })).resolves.toBe(
      'debrief%3As1'
    );
    await expect(enqueue('ai-derivative', 'summarize_conversation', { sessionId: 's1' }, { idempotencyKey: 'summarize:s1:4' })).resolves.toBeTruthy();
  });

  it('still collapses duplicates onto one job', async () => {
    await enqueue('ai-derivative', 'score_session_skills', { sessionId: 's2' }, { idempotencyKey: 'score:s2' });
    await enqueue('ai-derivative', 'score_session_skills', { sessionId: 's2' }, { idempotencyKey: 'score:s2' });
    const jobs = await queue().getJobs(['waiting', 'delayed', 'prioritized']);
    expect(jobs.filter((j) => j.name === 'score_session_skills')).toHaveLength(1);
  });
});
