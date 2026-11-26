import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = new Map<string, { v: string; exp?: number }>();
const live = (k: string) => {
  const e = store.get(k);
  if (!e) return undefined;
  if (e.exp !== undefined && e.exp <= Date.now()) {
    store.delete(k);
    return undefined;
  }
  return e;
};
const fakeRedis = {
  get: async (k: string) => live(k)?.v ?? null,
  set: async (k: string, v: string, _ex?: string, ttl?: number, nx?: string) => {
    if (nx === 'NX' && live(k)) return null;
    store.set(k, { v, exp: ttl ? Date.now() + ttl * 1000 : undefined });
    return 'OK';
  },
  del: async (k: string) => (store.delete(k) ? 1 : 0),
  expire: async (k: string, ttl: number) => {
    const e = live(k);
    if (e) e.exp = Date.now() + ttl * 1000;
    return e ? 1 : 0;
  },
  claimIdempotencyKey: async (k: string, ttl: string) => {
    if (live(k)) return 0;
    store.set(k, { v: '__CLAIMED__', exp: Date.now() + Number(ttl) * 1000 });
    return 1;
  },
};
vi.mock('../src/config/redis', () => ({ redisConnection: () => fakeRedis }));

import { withIdempotency } from '../src/lib/idempotency';

beforeEach(() => {
  store.clear();
  vi.useRealTimers();
});

describe('withIdempotency', () => {
  it('runs fn once for concurrent duplicates and returns the same result to both', async () => {
    const fn = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 50));
      return { n: 1 };
    });
    const [a, b] = await Promise.all([withIdempotency('k', 's', fn), withIdempotency('k', 's', fn)]);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(a).toEqual({ n: 1 });
    expect(b).toEqual({ n: 1 });
  });

  it('keeps the claim alive past its TTL while fn is still running (PS-02)', async () => {
    // claim TTL 1s, heartbeat 200ms, fn takes 1.6s: without the heartbeat the claim lapses and the duplicate re-runs fn.
    const fn = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 1600));
      return 'done';
    });
    const opts = { claimTtlSeconds: 1, heartbeatMs: 200 };
    const first = withIdempotency('slow', 's', fn, opts);
    await new Promise((r) => setTimeout(r, 1200));
    const dup = withIdempotency('slow', 's', fn, opts);
    expect(await Promise.all([first, dup])).toEqual(['done', 'done']);
    expect(fn).toHaveBeenCalledTimes(1);
  }, 10000);

  it('rejects the same key with a different request body (422)', async () => {
    await withIdempotency('k2', 's', async () => 'a', { requestHash: 'h1' });
    await expect(withIdempotency('k2', 's', async () => 'b', { requestHash: 'h2' })).rejects.toMatchObject({
      status: 422,
      code: 'IDEMPOTENCY_KEY_REUSED',
    });
    expect(await withIdempotency('k2', 's', async () => 'c', { requestHash: 'h1' })).toBe('a');
  });

  it('lets a retry re-run after a failure, even with an edited body', async () => {
    await expect(withIdempotency('k3', 's', async () => { throw new Error('x'); }, { requestHash: 'h1' })).rejects.toThrow('x');
    expect(await withIdempotency('k3', 's', async () => 'ok', { requestHash: 'h2' })).toBe('ok');
  });

  it('runs without a key straight through', async () => {
    const fn = vi.fn(async () => 1);
    await withIdempotency(undefined, 's', fn);
    await withIdempotency(undefined, 's', fn);
    expect(fn).toHaveBeenCalledTimes(2);
  });
});
