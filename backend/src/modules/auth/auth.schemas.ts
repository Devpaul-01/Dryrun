import { z } from 'zod';

/**
 * RFC 5321 limits: 64 characters before the '@', 254 in total. Supabase Auth
 * rejects longer addresses, and before this check that rejection surfaced to
 * the caller as a generic 500 instead of a validation error.
 */
const emailField = z
  .string()
  .trim()
  .email()
  .max(254)
  .refine((value) => value.split('@')[0].length <= 64, { message: 'Email address is too long' });

export const signupSchema = z.object({
  email: emailField,
  password: z.string().min(8).max(72),
  displayName: z.string().trim().min(1).max(120).optional(),
});

export const loginSchema = z.object({
  email: emailField,
  password: z.string().min(1),
});

export const forgotPasswordSchema = z.object({
  email: emailField,
});

export const resetPasswordSchema = z.object({
  token: z.string().min(1),
  newPassword: z.string().min(8).max(72),
});

export const verifyEmailSchema = z.object({
  token: z.string().min(1),
});

export const resendVerificationSchema = z.object({}).optional();

/**
 * FIX (mobile-readiness review): optional because a web session logging
 * out has no push token to send, and because a mobile client that hasn't
 * registered a push token yet (e.g. push permission was denied) shouldn't
 * be forced to send one.
 */
export const logoutSchema = z.object({ pushToken: z.string().min(1).optional() }).optional();

/**
 * FIX (CRIT-7): the account-deletion response has always told the user
 * they can "recover it by logging back in" within 14 days, but no such
 * flow existed — authenticate.ts unconditionally blocks any request from
 * a user with deleted_at set, so a soft-deleted user had no way to log
 * back in through the normal /login route at all. This is the schema for
 * the dedicated recovery endpoint that makes that promise real (see
 * auth.service.ts#recoverAccount and auth.routes.ts's new route).
 */
export const recoverAccountSchema = z.object({
  email: emailField,
  password: z.string().min(1),
});
