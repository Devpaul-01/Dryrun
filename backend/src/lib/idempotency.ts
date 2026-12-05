import { redisApi } from '../config/redis';
import { ApiError } from './apiError';

/**
 * Generic idempotency guard for client-retryable mutating actions
 * (e.g., playbook generation, send-message). The caller supplies an
 * `Idempotency-Key` header; if the same key is seen again within the TTL,
 * the cached result is returned instead of re-running the side effect.
 *
 * Only the caller that wins an atomic SET-if-not-exists claim (see
 * claimIdempotencyKey in config/redis.ts) runs `fn()`; a caller that loses the
 * claim polls for the winner's result instead of also executing the side
 * effect. That holds across any number of horizontally-scaled instances.
 *
 * AUDIT FIX (PS-02):
 *  - The claim is no longer a fixed 30 s. It is short (so a crashed holder is
 *    detected quickly) but is *heartbeat-extended* while `fn()` is still
 *    running, so a slow AI turn (the client allows 90 s) keeps its claim and a
 *    retry waits for the first result instead of re-running the turn.
 *  - Waiters poll for as long as the claim is alive (bounded by `maxWaitMs`).
 *  - `requestHash` binds a key to its request body: the same key with a
 *    different body is rejected with 422 instead of returning the earlier
 *    (unrelated) result. Callers should also put the user id (and session id)
 *    in `scope`.
 */
const DEFAULT_TTL_SECONDS = 60 * 60 * 24; // how long a completed result stays cached
const CLAIM_TTL_SECONDS = 30; // claim lifetime between heartbeats
const HEARTBEAT_MS = 10_000;
const POLL_INTERVAL_MS = 200;
const DEFAULT_MAX_WAIT_MS = 120_000;
const CLAIMED_SENTINEL = '__CLAIMED__'; // must match claimIdempotencyKey's Lua script in config/redis.ts

export interface IdempotencyOptions {
  /** Hash of the request body; a different body under the same key is a client error. */
  requestHash?: string;
  /** How long a waiting duplicate request polls for the first request to finish. */
  maxWaitMs?: number;
  claimTtlSeconds?: number;
  heartbeatMs?: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function withIdempotency<T>(
  key: string | undefined,
  scope: string,
  fn: () => Promise<T>,
  options: IdempotencyOptions = {}
): Promise<T> {
  if (!key) return fn();

  const claimTtl = options.claimTtlSeconds ?? CLAIM_TTL_SECONDS;
  const heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS;
  const maxWaitMs = options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
  const redis = redisApi();
  const redisKey = `idempotency:${scope}:${key}`;
  const hashKey = `${redisKey}:hash`;

  if (options.requestHash) {
    const stored = await redis.set(hashKey, options.requestHash, 'EX', DEFAULT_TTL_SECONDS, 'NX');
    if (stored === null) {
      const previous = await redis.get(hashKey);
      if (previous && previous !== options.requestHash) {
        throw new ApiError(422, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used with a different request.');
      }
    }
  }

  const run = async (): Promise<T> => {
    const timer = setInterval(() => {
      redis.expire(redisKey, claimTtl).catch(() => undefined);
    }, heartbeatMs);
    try {
      const result = await fn();
      await redis.set(redisKey, JSON.stringify(result), 'EX', DEFAULT_TTL_SECONDS);
      return result;
    } catch (err) {
      // A failed attempt must not leave the claim sentinel blocking a legitimate
      // retry, nor pin the key to this attempt's body.
      await redis.del(redisKey);
      if (options.requestHash) await redis.del(hashKey);
      throw err;
    } finally {
      clearInterval(timer);
    }
  };

  const existing = await redis.get(redisKey);
  if (existing && existing !== CLAIMED_SENTINEL) {
    return JSON.parse(existing) as T;
  }

  const wonClaim = existing === null && (await redis.claimIdempotencyKey(redisKey, String(claimTtl))) === 1;
  if (wonClaim) return run();

  // Another caller holds the claim — wait for its result while the claim is alive.
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    await sleep(POLL_INTERVAL_MS);
    const value = await redis.get(redisKey);
    if (value && value !== CLAIMED_SENTINEL) {
      return JSON.parse(value) as T;
    }
    if (value === null) break; // holder failed or crashed (claim lapsed) — try to take over
  }

  if ((await redis.claimIdempotencyKey(redisKey, String(claimTtl))) === 1) return run();

  const finalValue = await redis.get(redisKey);
  if (finalValue && finalValue !== CLAIMED_SENTINEL) {
    return JSON.parse(finalValue) as T;
  }
  // Still in progress somewhere: tell the client to retry rather than running a duplicate.
  throw new ApiError(409, 'REQUEST_IN_PROGRESS', 'This request is still being processed. Please retry shortly.');
}

const MAX_IDEMPOTENCY_KEY_LENGTH = 128;
/** Reads an optional `Idempotency-Key` header value. */
export function readIdempotencyKey(header: unknown): string | undefined {
  if (typeof header !== 'string' || header.length === 0) return undefined;
  if (header.length > MAX_IDEMPOTENCY_KEY_LENGTH) throw ApiError.badRequest('Idempotency-Key is too long.');
  return header;
}
