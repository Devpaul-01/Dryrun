import { describe, expect, it, vi } from 'vitest';

// FRONTEND_URL doubles as the CORS allow-origin, while the backend serves the
// verify/reset pages itself, so auth-email links have their own base URL.
const generateLink = vi.fn(async () => ({ data: { properties: { hashed_token: 'tok_1' } }, error: null }));
vi.mock('../../src/config/supabase', () => ({ supabaseAdmin: () => ({ auth: { admin: { generateLink } } }) }));
vi.mock('../../src/config/env', () => ({
  env: { logLevel: 'silent', isProduction: false, nodeEnv: 'test', frontendUrl: 'https://app.example', emailLinkBaseUrl: 'https://api.example', defaults: {} },
}));
vi.mock('../../src/modules/analytics/analytics.service', () => ({ trackEvent: vi.fn() }));
const buildVerificationEmailHtml = vi.fn((link: string) => `<a href="${link}">verify</a>`);
vi.mock('../../src/modules/notifications/email.service', () => ({ sendEmail: vi.fn(async () => undefined), buildVerificationEmailHtml }));

import * as authService from '../../src/modules/auth/auth.service';

describe('auth email links', () => {
  it('builds the verification link on EMAIL_LINK_BASE_URL, not the CORS origin', async () => {
    await authService.resendVerification('u1', 'a@x.co');
    expect(buildVerificationEmailHtml).toHaveBeenCalledWith('https://api.example/verify-email?token=tok_1');
    expect(generateLink).toHaveBeenCalledWith(expect.objectContaining({ options: expect.objectContaining({ redirectTo: 'https://api.example/verify-email' }) }));
  });
});
