import { supabaseAdmin } from './supabase';
import { env } from './env';
import { redisApi } from './redis';
import { createLogger } from './logger';

const log = createLogger('system-config');

/**
 * `system_config` is a small key/value table (see db/migrations) holding
 * flags that must be changeable without a redeploy — most importantly
 * `payment_enforcement_enabled` (architecture doc §0.6 / §14.6).
 *
 * Reads are cached in Redis for a short TTL to avoid a DB round trip on
 * every single gated request; writes (via the admin endpoint) invalidate
 * the cache immediately rather than waiting for TTL expiry, since an admin
 * flipping a flag expects it to take effect right away.
 */
const CACHE_TTL_SECONDS = 30;
const cacheKey = (key: string) => `system_config:${key}`;

export async function getConfig<T = unknown>(key: string, fallback: T): Promise<T> {
  // AUDIT FIX (AW-11): Redis only caches this value. A Redis failure falls through to the database.
  try {
    const cached = await redisApi().get(cacheKey(key));
    if (cached !== null) {
      try {
        return JSON.parse(cached) as T;
      } catch {
        // fall through to DB read on parse failure
      }
    }
  } catch (err) {
    log.warn({ err, key }, 'system_config cache read failed — reading the database');
  }

  const { data, error } = await supabaseAdmin()
    .from('system_config')
    .select('value')
    .eq('key', key)
    .maybeSingle();
  // A failed read is not "the key is unset": surface it rather than silently applying the default
  // (which for payment_enforcement_enabled would change who is billed). Callers get the error.
  if (error) throw error;

  const value = (data?.value as T) ?? fallback;
  try {
    await redisApi().set(cacheKey(key), JSON.stringify(value), 'EX', CACHE_TTL_SECONDS);
  } catch (err) {
    log.warn({ err, key }, 'system_config cache write failed');
  }
  return value;
}

export async function setConfig(key: string, value: unknown, updatedBy: string): Promise<void> {
  const { error } = await supabaseAdmin().from('system_config').upsert({
    key,
    value,
    updated_at: new Date().toISOString(),
    updated_by: updatedBy,
  });
  if (error) throw error;
  try {
    await redisApi().del(cacheKey(key));
  } catch (err) {
    // The cached copy expires within CACHE_TTL_SECONDS; the write itself succeeded.
    log.warn({ err, key }, 'system_config cache invalidation failed');
  }
}

export async function isPaymentEnforcementEnabled(): Promise<boolean> {
  return getConfig<boolean>('payment_enforcement_enabled', env.defaults.paymentEnforcementEnabled);
}
