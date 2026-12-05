import { NextFunction, Request, Response } from 'express';
import * as Sentry from '@sentry/node';
import { ApiError } from '../lib/apiError';
import { createLogger } from '../config/logger';
import { isRedisUnavailableError } from '../lib/redisErrors';
import { EmailDeliveryError } from '../modules/notifications/email.service';

const log = createLogger('error-handler');

/**
 * Step 10 of the global middleware stack — terminal.
 *
 * The single place the `{ error, message, details }` shape is constructed.
 * No route or service handler ever builds this shape itself; they throw
 * `ApiError` (or let an unexpected error propagate) and this middleware
 * translates it.
 *
 * Every error is logged with the request ID attached so it's correlatable
 * with the Sentry event and with any background job the request enqueued.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function errorHandler(err: unknown, req: Request, res: Response, next: NextFunction): void {
  if (err instanceof ApiError) {
    if (err.status >= 500) {
      log.error({ err, requestId: req.requestId }, err.message);
      Sentry.captureException(err);
    } else {
      log.warn({ code: err.code, requestId: req.requestId }, err.message);
    }
    // FIX (backend-takeover audit, Task #16 — mobile-readiness review):
    // the one place that actually sets the HTTP response, so the one
    // place that can turn ApiError.retryAfterSeconds (middleware/
    // rateLimit.ts) into the standard Retry-After header — see that
    // field's own comment for the full rationale.
    if (err.retryAfterSeconds !== undefined) {
      res.set('Retry-After', String(err.retryAfterSeconds));
    }
    res.status(err.status).json({
      error: err.code,
      message: err.message,
      ...(err.details ? { details: err.details } : {}),
      ...(err.retryAfterSeconds !== undefined ? { retry_after_seconds: err.retryAfterSeconds } : {}),
    });
    return;
  }

  // AUDIT FIX (AW-11): a request that needed Redis for correctness (locks, idempotency) during an outage
  // is a retryable 503, not an opaque 500.
  if (isRedisUnavailableError(err)) {
    log.error({ err, requestId: req.requestId }, 'Redis unavailable');
    Sentry.captureException(err);
    res.set('Retry-After', '5');
    res.status(503).json({ error: 'SERVICE_UNAVAILABLE', message: 'Service temporarily unavailable. Please retry shortly.' });
    return;
  }

  // AUDIT FIX (JC-06): a request whose email could not be delivered reports a retryable 503 instead of success.
  if (err instanceof EmailDeliveryError) {
    log.error({ err, requestId: req.requestId }, 'Email delivery failed');
    Sentry.captureException(err);
    res.set('Retry-After', '30');
    res.status(503).json({ error: 'EMAIL_UNAVAILABLE', message: 'We could not send the email right now. Please try again shortly.' });
    return;
  }

  log.error({ err, requestId: req.requestId }, 'Unhandled error');
  Sentry.captureException(err);
  res.status(500).json({
    error: 'INTERNAL_ERROR',
    message: 'Something went wrong on our end. Please try again.',
  });
}
