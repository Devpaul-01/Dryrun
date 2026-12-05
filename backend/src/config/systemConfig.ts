import { supabaseAdmin } from './supabase';
import { env } from './env';
import { z } from 'zod';
import { ApiError } from '../lib/apiError';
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

/**
 * AUDIT FIX (AW-12): the only keys an admin may set, each with the schema its value must satisfy.
 * Adding a flag means adding it here, which is what makes "any key, any value" impossible.
 */
export const CONFIG_SCHEMAS = {
  payment_enforcement_enabled: z.boolean(),
} as const;
export type ConfigKey = keyof typeof CONFIG_SCHEMAS;

export function isKnownConfigKey(key: string): key is ConfigKey {
  return Object.prototype.hasOwnProperty.call(CONFIG_SCHEMAS, key);
}

/** Validates `value` for `key`; throws a 400 naming the problem. */
export function parseConfigValue(key: string, value: unknown): unknown {
  if (!isKnownConfigKey(key)) throw ApiError.badRequest(`Unknown system config key "${key}".`);
  const parsed = CONFIG_SCHEMAS[key].safeParse(value);
  if (!parsed.success) throw ApiError.badRequest(`Invalid value for "${key}": ${parsed.error.issues[0]?.message ?? 'invalid'}.`);
  return parsed.data;
}

export async function setConfig(key: string, value: unknown, updatedBy: string): Promise<{ previous: unknown }> {
  const checked = parseConfigValue(key, value);
  // Upsert + audit row happen in one transaction inside the function.
  const { data, error } = await supabaseAdmin().rpc('set_system_config', { p_key: key, p_value: checked, p_actor: updatedBy });
  if (error) throw ApiError.internal('Failed to update the system config.');
  try {
    await redisApi().del(cacheKey(key));
  } catch (err) {
    // The cached copy expires within CACHE_TTL_SECONDS; the write itself succeeded.
    log.warn({ err, key }, 'system_config cache invalidation failed');
  }
  return { previous: data };
}

export async function isPaymentEnforcementEnabled(): Promise<boolean> {
  return getConfig<boolean>('payment_enforcement_enabled', env.defaults.paymentEnforcementEnabled);
}
