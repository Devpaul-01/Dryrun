import Redis from 'ioredis';

/** Real Redis for tests that exercise Lua/locking semantics. Set REDIS_TEST_URL (e.g. redis://127.0.0.1:6390). */
export const REDIS_TEST_URL = process.env.REDIS_TEST_URL;
export const hasTestRedis = Boolean(REDIS_TEST_URL);

export function createTestRedis(): Redis {
  return new Redis(REDIS_TEST_URL as string, { maxRetriesPerRequest: 1 });
}
