import { createHash } from 'crypto';
import type { User } from '@supabase/supabase-js';
import { env } from '../config/env';

/**
 * AUDIT FIX (AW-03): every authenticated request used to make a network round trip to Supabase Auth
 * (`auth.getUser`) and then read the profile row. The Auth call is the slow, rate-limited one, so its
 * successful result is cached in-process for a short time, keyed by a hash of the token. The profile
 * row is still read fresh on every request, so workspace switches, deletion and email verification
 * keep taking effect immediately (see switchCurrentWorkspace's note).
 *
 * Trade-off: a token revoked on another instance can keep working for up to the TTL (default 30s,
 * AUTH_TOKEN_CACHE_TTL_SECONDS; 0 disables). logout-all drops the user's entries on the instance that
 * handled it. Only successful verifications are cached — a failure is always re-checked.
 */
interface Entry {
  user: User;
  expiresAt: number;
}

const MAX_ENTRIES = 5000;
const entries = new Map<string, Entry>();

const keyFor = (token: string) => createHash('sha256').update(token).digest('hex');

export function getCachedAuthUser(token: string): User | null {
  const ttl = env.authTokenCacheTtlSeconds;
  if (!ttl) return null;
  const key = keyFor(token);
  const hit = entries.get(key);
  if (!hit) return null;
  if (hit.expiresAt <= Date.now()) {
    entries.delete(key);
    return null;
  }
  return hit.user;
}

export function cacheAuthUser(token: string, user: User): void {
  const ttl = env.authTokenCacheTtlSeconds;
  if (!ttl) return;
  if (entries.size >= MAX_ENTRIES) {
    const now = Date.now();
    for (const [k, v] of entries) if (v.expiresAt <= now) entries.delete(k);
    if (entries.size >= MAX_ENTRIES) entries.delete(entries.keys().next().value as string); // evict oldest
  }
  entries.set(keyFor(token), { user, expiresAt: Date.now() + ttl * 1000 });
}

export function invalidateAuthCacheForUser(userId: string): void {
  for (const [k, v] of entries) if (v.user.id === userId) entries.delete(k);
}

export function clearAuthCache(): void {
  entries.clear();
}
