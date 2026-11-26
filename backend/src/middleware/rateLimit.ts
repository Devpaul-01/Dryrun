import { NextFunction, Request, Response } from 'express';
import { redisConnection } from '../config/redis';
import { ApiError } from '../lib/apiError';
import { createLogger } from '../config/logger';
import { createHash } from 'crypto';

const rateLimitLog = createLogger('rate-limit');

/**
 * Step 3 of the global middleware stack.
 *
 * A small, dependency-free fixed-window counter backed by Redis —
 * deliberately simpler than a full sliding-window/token-bucket
 * implementation, which is unnecessary precision for this product's actual
 * abuse patterns (bursts from a single bad client, not sophisticated
 * distributed attacks at this stage).
 *
 * Tiers, per the architecture doc §19.5:
 *  - high-frequency/low-cost   (message send)          → generous
 *  - low-frequency/high-cost   (persona/playbook gen)   → tight
 *  - anonymous/abuse-prone     (demo, signup, resend)   → keyed by IP+fingerprint
 *  - webhook endpoint                                    → its own tight limit
 */
interface RateLimitOptions {
  windowSeconds: number;
  max: number;
  keyGenerator: (req: Request) => string;
  message?: string;
  /**
   * Counter namespace. Defaults to the matched route pattern, so routes with a
   * path parameter (a token, an id) share one counter instead of one per value.
   */
  name?: string;
  /** If Redis is unreachable: let the request through (default) or reject it with 503. */
  failClosed?: boolean;
}

/**
 * AUDIT FIX (AW-13): the previous limiter did INCR then a separate EXPIRE (a crash or a
 * dropped connection in between left a counter that never expired) and was a plain fixed
 * window, so a client could send 2x the limit across a window boundary. This is a sliding
 * window *counter*: one atomic Lua call increments the current window and returns the
 * previous window's count, and the effective count is
 *     previous * (fraction of the window still ahead) + current
 * which smooths the boundary burst to ~1x the limit.
 */
const SLIDING_WINDOW_LUA = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]) * 2) end
local previous = tonumber(redis.call('GET', KEYS[2]) or '0')
return {current, previous}
`;

export function rateLimit(options: RateLimitOptions) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const identity = options.keyGenerator(req);
      const windowMs = options.windowSeconds * 1000;
      const now = Date.now();
      const bucket = Math.floor(now / windowMs);
      const name = options.name ?? `${req.baseUrl}${req.route?.path ?? req.path}`;
      const base = `ratelimit:${name}:${identity}`;

      let current: number;
      let previous: number;
      try {
        const redis = redisConnection();
        const result = (await (redis as any).eval(
          SLIDING_WINDOW_LUA,
          2,
          `${base}:${bucket}`,
          `${base}:${bucket - 1}`,
          String(options.windowSeconds)
        )) as [number, number];
        current = Number(result[0]);
        previous = Number(result[1]);
      } catch (err) {
        if (options.failClosed) throw ApiError.serviceUnavailable('Service temporarily unavailable. Please retry shortly.');
        // Fail open: a cache outage must not take the whole API down with it.
        rateLimitLog.warn({ err, name }, 'Rate limiter unavailable — allowing request');
        next();
        return;
      }

      const elapsedFraction = (now % windowMs) / windowMs;
      const effective = previous * (1 - elapsedFraction) + current;

      if (effective > options.max) {
        // Seconds until the current window ends: a conservative, simple Retry-After.
        const retryAfterSeconds = Math.max(1, Math.ceil(((bucket + 1) * windowMs - now) / 1000));
        throw ApiError.rateLimited(options.message, retryAfterSeconds);
      }
      next();
    } catch (err) {
      next(err);
    }
  };
}

const byUserOrIp = (req: Request) => req.user?.id ?? req.ip ?? 'unknown';
const byIp = (req: Request) => req.ip ?? 'unknown';
const sha = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 32);
const bodyField = (req: Request, field: string): string => {
  const v = (req.body as Record<string, unknown> | undefined)?.[field];
  return typeof v === 'string' ? v.trim().toLowerCase() : '';
};
const byIpAndEmail = (req: Request) => `${req.ip ?? 'unknown'}:${sha(bodyField(req, 'email'))}`;

/** High-frequency, low-cost: live message send. */
export const messageRateLimit = rateLimit({
  windowSeconds: 60,
  max: 60,
  keyGenerator: byUserOrIp,
});

/** Low-frequency, high-cost: persona-from-document, playbook generation. */
export const expensiveActionRateLimit = rateLimit({
  windowSeconds: 300,
  max: 10,
  keyGenerator: byUserOrIp,
  message: 'Too many generation requests. Please wait a few minutes and try again.',
});

/**
 * Anonymous/abuse-prone: demo start, demo convert. (Auth endpoints have their own, differently
 * shaped limiters below — AW-04.)
 */
export const anonymousActionRateLimit = rateLimit({
  windowSeconds: 3600,
  max: 5,
  keyGenerator: byIp,
});

// ── Auth limiters (AW-04) ────────────────────────────────────────────────────
// The old single "5 per hour per IP" bucket was shared by login, signup AND token refresh, so
// everyone behind one campus/office/CGNAT address was locked out within minutes. The limits now
// match what each endpoint is actually protecting.

/** Login: brute-force protection per (IP + email) plus a generous per-IP ceiling for credential stuffing. */
export const loginAccountRateLimit = rateLimit({
  name: 'auth:login:account', windowSeconds: 900, max: 8, keyGenerator: byIpAndEmail,
  message: 'Too many login attempts. Please wait a few minutes and try again.',
});
export const loginIpRateLimit = rateLimit({
  name: 'auth:login:ip', windowSeconds: 600, max: 100, keyGenerator: byIp,
  message: 'Too many login attempts from this network. Please wait a few minutes and try again.',
});

/** Signup: per-IP, sized for a shared network. */
export const signupRateLimit = rateLimit({
  name: 'auth:signup', windowSeconds: 3600, max: 30, keyGenerator: byIp,
  message: 'Too many sign-up attempts from this network. Please try again later.',
});

/**
 * Token refresh: every signed-in client calls this whenever its access token expires, so it is keyed
 * by the refresh token itself (one client = one budget) with a high per-IP ceiling on top.
 */
export const refreshTokenRateLimit = rateLimit({
  name: 'auth:refresh:token', windowSeconds: 60, max: 20,
  keyGenerator: (req) => `${sha(typeof req.body?.refresh_token === 'string' ? req.body.refresh_token : '')}`,
});
export const refreshIpRateLimit = rateLimit({ name: 'auth:refresh:ip', windowSeconds: 60, max: 600, keyGenerator: byIp });

/** Email-sending / account-recovery actions: strict per (IP + email), moderate per IP. */
export const accountEmailRateLimit = rateLimit({
  name: 'auth:account-email', windowSeconds: 3600, max: 5, keyGenerator: byIpAndEmail,
  message: 'Too many requests for this account. Please try again later.',
});
export const accountActionIpRateLimit = rateLimit({
  name: 'auth:account-ip', windowSeconds: 3600, max: 60, keyGenerator: byIp,
  message: 'Too many requests from this network. Please try again later.',
});
/** Token-consuming actions (verify-email, reset-password): bounded per IP; the token itself is unguessable. */
export const tokenActionRateLimit = rateLimit({
  name: 'auth:token-action', windowSeconds: 600, max: 30, keyGenerator: byIp,
});
/** Authenticated resend-verification: per user, not per IP. */
export const resendVerificationRateLimit = rateLimit({
  name: 'auth:resend-verification', windowSeconds: 3600, max: 5, keyGenerator: byUserOrIp,
  message: 'Too many verification emails requested. Please try again later.',
});

/** Demo chat: each message is a paid AI call, so bound it per IP (the path already carries the token). */
export const demoMessageRateLimit = rateLimit({
  windowSeconds: 60,
  max: 10,
  keyGenerator: byIp,
});

/** Public, unauthenticated read endpoints (e.g. shared playbook links): generous, but bounded per IP. */
export const publicReadRateLimit = rateLimit({
  windowSeconds: 60,
  max: 120,
  keyGenerator: byIp,
});

/** Webhook endpoint — bounds an attacker's probing attempts even though the caller is a trusted provider. */
export const webhookRateLimit = rateLimit({
  windowSeconds: 60,
  max: 120,
  keyGenerator: byIp,
});

/** Standard per-route default for everything else not explicitly tiered above. */
export const defaultRateLimit = rateLimit({
  // One bucket per user across the whole authed API (it used to be one per *path*, i.e. unbounded
  // key cardinality, and it was incremented once per duplicate middleware mount — AW-02).
  name: 'default',
  windowSeconds: 60,
  max: 300,
  keyGenerator: byUserOrIp,
});

/**
 * Admin WRITE actions specifically (job retry, system-config changes) —
 * NOT applied to admin read endpoints (/jobs, /audit-log, /ai-scoring/sample),
 * which a legitimate ops dashboard may poll more frequently than a rare,
 * deliberate write action warrants. requireAdmin (authorization) already
 * gates every admin route; this adds a rate ceiling on top so a
 * compromised admin session or a buggy internal script can't rapid-fire
 * config flips or job retries. Tighter than expensiveActionRateLimit
 * since these actions are rarer and higher-consequence than a user
 * generating a persona.
 */
export const adminActionRateLimit = rateLimit({
  windowSeconds: 300,
  max: 20,
  keyGenerator: byUserOrIp,
  message: 'Too many admin actions in a short period. Please slow down.',
});

/**
 * Upload provisioning (signed-URL issuance, upload-complete). Each call
 * triggers a real Supabase Storage API call and (on complete) an AV-scan
 * job enqueue — not free, but also a legitimate burst pattern exists
 * (attaching several files to one message means several rapid calls to
 * POST /signed-url, per upload.routes.ts's own documented one-file-at-a-
 * time design). Set well above a normal multi-file attachment burst,
 * well below what the 120/min default would otherwise allow.
 */
export const uploadRateLimit = rateLimit({
  windowSeconds: 60,
  max: 20,
  keyGenerator: byUserOrIp,
  message: 'Too many upload requests. Please wait a moment and try again.',
});

/**
 * Full-account data export (GET /user/export) — enqueues a job that reads
 * a user's entire session/persona/playbook history and writes a file to
 * storage. A genuinely rare, deliberate action; same order of magnitude
 * as anonymousActionRateLimit but keyed by authenticated user rather than
 * IP, since this route requires authentication.
 */
export const exportRateLimit = rateLimit({
  windowSeconds: 3600,
  max: 3,
  keyGenerator: byUserOrIp,
  message: 'Too many export requests. Please wait before requesting another export.',
});
