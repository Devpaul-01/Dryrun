import nodemailer from 'nodemailer';
import { env } from '../../config/env';
import { createLogger } from '../../config/logger';

const log = createLogger('email-service');

interface SendEmailInput {
  to: string;
  subject: string;
  html: string;
}

/** The provider rejected or could not deliver the message. Retryable: queue jobs rethrow it so BullMQ retries. */
export class EmailDeliveryError extends Error {
  constructor(message: string, readonly cause?: unknown) {
    super(message);
    this.name = 'EmailDeliveryError';
  }
}

const EMAIL_TIMEOUT_MS = Number(process.env.EMAIL_TIMEOUT_MS ?? 15_000);

type SmtpTransporter = ReturnType<typeof nodemailer.createTransport>;
let smtpTransporter: SmtpTransporter | null = null;
function getSmtpTransporter(): SmtpTransporter {
  // AUDIT FIX (JC-06): one pooled transporter with timeouts, not a new connection per send with none.
  if (!smtpTransporter) {
    smtpTransporter = nodemailer.createTransport({
      host: env.email.smtp.host,
      port: env.email.smtp.port,
      secure: env.email.smtp.port === 465,
      auth: { user: env.email.smtp.user, pass: env.email.smtp.pass },
      pool: true,
      connectionTimeout: EMAIL_TIMEOUT_MS,
      greetingTimeout: EMAIL_TIMEOUT_MS,
      socketTimeout: EMAIL_TIMEOUT_MS,
    });
  }
  return smtpTransporter;
}

let resendClient: { emails: { send: (p: any) => Promise<{ data?: unknown; error?: { message?: string; name?: string } | null }> } } | null = null;
async function getResend() {
  if (!resendClient) {
    const { Resend } = await import('resend');
    resendClient = new Resend(env.email.resendApiKey) as unknown as NonNullable<typeof resendClient>;
  }
  return resendClient;
}

function withEmailTimeout<T>(p: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new EmailDeliveryError(`email provider timed out after ${EMAIL_TIMEOUT_MS}ms`)), EMAIL_TIMEOUT_MS);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer!));
}

/**
 * Provider-agnostic transactional email. Defaults to console output in local dev (EMAIL_PROVIDER=console).
 *
 * AUDIT FIX (JC-06): every failure THROWS an EmailDeliveryError. The Resend SDK resolves to `{ data, error }`
 * instead of throwing on API errors, and that result used to be ignored, so verification, password-reset,
 * payment-failed and weekly emails could be lost without a trace.
 */
export async function sendEmail(input: SendEmailInput): Promise<void> {
  if (env.email.provider === 'smtp') {
    try {
      await withEmailTimeout(getSmtpTransporter().sendMail({ from: env.email.from, ...input }));
    } catch (err) {
      if (err instanceof EmailDeliveryError) throw err;
      throw new EmailDeliveryError(`SMTP send failed: ${(err as Error).message}`, err);
    }
    return;
  }

  if (env.email.provider === 'resend') {
    let result: { data?: unknown; error?: { message?: string; name?: string } | null };
    try {
      result = await withEmailTimeout((await getResend()).emails.send({ from: env.email.from, ...input }));
    } catch (err) {
      if (err instanceof EmailDeliveryError) throw err;
      throw new EmailDeliveryError(`Resend request failed: ${(err as Error).message}`, err);
    }
    if (result?.error) {
      throw new EmailDeliveryError(`Resend rejected the email: ${result.error.name ?? 'error'}: ${result.error.message ?? 'unknown'}`, result.error);
    }
    return;
  }

  log.info({ to: input.to, subject: input.subject }, `[console email] ${input.html.slice(0, 400)}`);
}

/**
 * FIX (backend-takeover audit, Task #15): no HTML-escaping existed
 * anywhere in the email-building layer. buildWorkspaceInviteEmailHtml
 * interpolated workspaceName and inviterName — both directly
 * user-controlled (profile.routes.ts: display_name up to 120 chars;
 * workspace.schemas.ts: name up to 200 chars, length-bounded but never
 * HTML-escaped) — straight into the email's <strong>/body text with no
 * escaping at all. Verified directly: setting a display name to
 * `<a href="https://phishing.example/login">Click here to verify your
 * DryRun account</a>` and sending a workspace invite produces exactly
 * that clickable phishing link, styled as ordinary invite text, in a
 * real transactional email sent from DryRun's own address to the
 * invitee — a stored HTML-injection vulnerability reachable by any
 * authenticated user against anyone they invite, no admin privilege or
 * special access needed. A workspace name containing an <img onerror=...>
 * payload was verified the same way.
 *
 * Fixed by escaping every interpolated value that didn't already go
 * through `link` (hrefs built from our own app URLs, not user input, so
 * intentionally left unescaped — escaping `&` in a URL query string
 * would corrupt it). Applied here and to buildWeeklySummaryEmailHtml in
 * sendWeeklySummary.worker.ts, which had the same gap for AI-generated
 * debrief/curriculum text.
 */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function buildVerificationEmailHtml(link: string): string {
  return `<p>Welcome to DryRun. Confirm your email to get started:</p>
<p><a href="${link}">${link}</a></p>
<p>This link expires in 24 hours.</p>`;
}

export function buildPasswordResetEmailHtml(link: string): string {
  return `<p>Reset your DryRun password:</p>
<p><a href="${link}">${link}</a></p>
<p>If you didn't request this, you can safely ignore this email. This link expires in 1 hour.</p>`;
}

export function buildWorkspaceInviteEmailHtml(workspaceName: string, inviterName: string, link: string): string {
  return `<p>${escapeHtml(inviterName)} invited you to join <strong>${escapeHtml(workspaceName)}</strong> on DryRun.</p>
<p><a href="${link}">${link}</a></p>
<p>This invite expires in 7 days.</p>`;
}

export function buildPaymentFailedEmailHtml(link: string): string {
  return `<p>We couldn't process your DryRun subscription renewal. Please update your payment method to keep your access.</p>
<p><a href="${link}">${link}</a></p>`;
}
