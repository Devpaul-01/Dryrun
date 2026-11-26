import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type Redis from 'ioredis';
import { createTestRedis, hasTestRedis } from '../helpers/testRedis';

let redis: Redis;
vi.mock('../../src/config/redis', () => ({ redisConnection: () => redis }));
vi.mock('../../src/config/logger', () => ({ createLogger: () => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() }) }));

import { withRedisLock } from '../../src/lib/redisLock';
import { cached, invalidateTag } from '../../src/config/cache';

describe.skipIf(!hasTestRedis)('redis lock + cache (real Redis)', () => {
  beforeAll(() => {
    redis = createTestRedis();
  });
  beforeEach(async () => {
    await redis.flushdb();
  });
  afterAll(async () => {
    await redis.quit();
  });

  it('only one of two concurrent callers runs; the other is told the lock is busy (PS-03)', async () => {
    const fn = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 100));
      return 'ok';
    });
    const [a, b] = await Promise.all([withRedisLock('lk', fn), withRedisLock('lk', fn)]);
    expect(fn).toHaveBeenCalledTimes(1);
    expect([a.acquired, b.acquired].sort()).toEqual([false, true]);
  });

  it('releases the lock when fn throws, and never releases someone else\'s lock', async () => {
    await expect(withRedisLock('lk2', async () => { throw new Error('x'); })).rejects.toThrow('x');
    expect((await withRedisLock('lk2', async () => 1)).acquired).toBe(true);

    await withRedisLock('lk3', async () => {
      await redis.set('lk3', 'someone-else'); // our lock "expired" and another holder took it
    });
    expect(await redis.get('lk3')).toBe('someone-else');
  });

  it('keeps the lock past its TTL while fn is running (heartbeat)', async () => {
    const holder = withRedisLock('lk4', () => new Promise((r) => setTimeout(r, 2200)), { ttlSeconds: 1, heartbeatMs: 300 });
    await new Promise((r) => setTimeout(r, 1600));
    expect((await withRedisLock('lk4', async () => 1)).acquired).toBe(false);
    await holder;
  }, 10000);

  it('does not store a cache value computed before a concurrent tag invalidation (PS-12)', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = cached('k1', { ttlSeconds: 60, tags: ['t'] }, async () => {
      await gate; // the read is "in flight" ...
      return 'stale';
    });
    await new Promise((r) => setTimeout(r, 50));
    await invalidateTag('t'); // ... a write invalidates the tag ...
    release();
    expect(await slow).toBe('stale'); // the caller still gets its value
    expect(await redis.get('k1')).toBeNull(); // ... but it is not cached
    expect(await cached('k1', { ttlSeconds: 60, tags: ['t'] }, async () => 'fresh')).toBe('fresh');
  });

  it('caches normally and invalidates by tag', async () => {
    const fetcher = vi.fn(async () => ({ n: 1 }));
    await cached('k2', { ttlSeconds: 60, tags: ['t2'] }, fetcher);
    await cached('k2', { ttlSeconds: 60, tags: ['t2'] }, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await invalidateTag('t2');
    await cached('k2', { ttlSeconds: 60, tags: ['t2'] }, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});
