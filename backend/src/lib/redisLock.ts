import { randomBytes } from 'crypto';
import { redisConnection } from '../config/redis';

/**
 * Minimal Redis mutual-exclusion lock (SET NX PX + compare-and-delete release).
 * The lock is heartbeat-extended while `fn()` runs, so a long AI turn keeps it,
 * and it still expires on its own if the holder's process dies.
 *
 * Returns `null` (without running `fn`) when the lock is already held, so the
 * caller can answer 409 instead of queueing a duplicate turn (audit PS-03).
 */
const RELEASE_LUA = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end`;

export interface LockOptions {
  ttlSeconds?: number;
  heartbeatMs?: number;
}

export async function withRedisLock<T>(key: string, fn: () => Promise<T>, options: LockOptions = {}): Promise<{ acquired: true; value: T } | { acquired: false }> {
  const ttl = options.ttlSeconds ?? 60;
  const heartbeatMs = options.heartbeatMs ?? 15_000;
  const redis = redisConnection();
  const token = randomBytes(12).toString('hex');

  const got = await redis.set(key, token, 'EX', ttl, 'NX');
  if (got !== 'OK') return { acquired: false };

  const timer = setInterval(() => {
    redis.expire(key, ttl).catch(() => undefined);
  }, heartbeatMs);
  try {
    return { acquired: true, value: await fn() };
  } finally {
    clearInterval(timer);
    await (redis as any).eval(RELEASE_LUA, 1, key, token).catch(() => undefined);
  }
}
