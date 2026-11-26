import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type Redis from 'ioredis';
import type { Request, Response } from 'express';
import { createTestRedis, hasTestRedis } from '../helpers/testRedis';

let redis: Redis;
let redisBroken = false;
vi.mock('../../src/config/redis', () => ({
  redisConnection: () => {
    if (redisBroken) throw new Error('redis down');
    return redis;
  },
}));
vi.mock('../../src/config/logger', () => ({ createLogger: () => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() }) }));

import { rateLimit, refreshTokenRateLimit, loginAccountRateLimit } from '../../src/middleware/rateLimit';

const run = async (mw: ReturnType<typeof rateLimit>, req: Partial<Request>) => {
  let err: any;
  await mw({ route: { path: '/x' }, baseUrl: '/t', path: '/x', ip: '1.1.1.1', body: {}, ...req } as Request, {} as Response, (e?: unknown) => {
    err = e;
  });
  return err as { status?: number; retryAfterSeconds?: number } | undefined;
};

describe.skipIf(!hasTestRedis)('rateLimit (real Redis)', () => {
  beforeAll(() => {
    redis = createTestRedis();
  });
  beforeEach(async () => {
    redisBroken = false;
    await redis.flushdb();
  });
  afterAll(async () => {
    await redis.quit();
  });

  it('allows `max` requests, rejects the next with a Retry-After', async () => {
    const mw = rateLimit({ windowSeconds: 60, max: 3, keyGenerator: () => 'k' });
    for (let i = 0; i < 3; i++) expect(await run(mw, {})).toBeUndefined();
    const err = await run(mw, {});
    expect(err?.status).toBe(429);
    expect(err?.retryAfterSeconds).toBeGreaterThanOrEqual(1);
  });

  it('always sets a TTL on the counter (no INCR/EXPIRE gap)', async () => {
    const mw = rateLimit({ windowSeconds: 60, max: 10, keyGenerator: () => 'ttl' });
    await run(mw, {});
    const keys = await redis.keys('ratelimit:*');
    expect(keys).toHaveLength(1);
    expect(await redis.ttl(keys[0])).toBeGreaterThan(0);
  });

  it('counts concurrent requests exactly', async () => {
    const mw = rateLimit({ windowSeconds: 60, max: 10, keyGenerator: () => 'conc' });
    const results = await Promise.all(Array.from({ length: 25 }, () => run(mw, {})));
    expect(results.filter((r) => r === undefined)).toHaveLength(10);
  });

  it('weights the previous window so a boundary burst cannot double the limit', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const mw = rateLimit({ windowSeconds: 60, max: 10, keyGenerator: () => 'edge' });
      vi.setSystemTime(new Date(Math.floor(Date.now() / 60000) * 60000 + 59_000)); // 1s before a boundary
      for (let i = 0; i < 10; i++) expect(await run(mw, {})).toBeUndefined();
      vi.setSystemTime(new Date(Date.now() + 2_000)); // 1s after the boundary: a fixed window would reset
      expect((await run(mw, {}))?.status).toBe(429);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails open when Redis is down, and 503 when configured fail-closed', async () => {
    redisBroken = true;
    expect(await run(rateLimit({ windowSeconds: 60, max: 1, keyGenerator: () => 'a' }), {})).toBeUndefined();
    expect((await run(rateLimit({ windowSeconds: 60, max: 1, keyGenerator: () => 'a', failClosed: true }), {}))?.status).toBe(503);
  });

  it('refresh is budgeted per refresh token, not per IP (AW-04)', async () => {
    // 20 users behind one IP each refresh a few times: nobody is limited.
    for (let user = 0; user < 20; user++) {
      for (let i = 0; i < 6; i++) {
        expect(await run(refreshTokenRateLimit, { body: { refresh_token: `tok-${user}` } })).toBeUndefined();
      }
    }
  });

  it('login is limited per IP+email, so another account on the same IP is unaffected (AW-04)', async () => {
    for (let i = 0; i < 8; i++) expect(await run(loginAccountRateLimit, { body: { email: 'a@x.co' } })).toBeUndefined();
    expect((await run(loginAccountRateLimit, { body: { email: 'A@x.co ' } }))?.status).toBe(429); // normalised
    expect(await run(loginAccountRateLimit, { body: { email: 'b@x.co' } })).toBeUndefined();
  });
});
