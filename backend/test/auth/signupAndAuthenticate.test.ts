import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeSupabase, FakeCall, FakeResult } from '../helpers/fakeSupabase';

let fake = createFakeSupabase(() => ({ data: null }));
const createUser = vi.fn();
const deleteUser = vi.fn();
const getUser = vi.fn();
const generateLink = vi.fn();
vi.mock('../../src/config/supabase', () => ({
  supabaseAdmin: () => ({
    from: fake.client.from.bind(fake.client),
    rpc: fake.client.rpc.bind(fake.client),
    auth: { getUser, admin: { createUser, deleteUser, generateLink } },
  }),
}));
const env = vi.hoisted(() => ({ logLevel: 'silent', isProduction: false, nodeEnv: 'test', frontendUrl: 'http://x', emailLinkBaseUrl: 'http://x', authTokenCacheTtlSeconds: 30, defaults: {} }));
vi.mock('../../src/config/env', () => ({ env }));
vi.mock('../../src/modules/analytics/analytics.service', () => ({ trackEvent: vi.fn() }));
const sendEmail = vi.fn();
vi.mock('../../src/modules/notifications/email.service', () => ({ sendEmail: (...a: unknown[]) => sendEmail(...a), buildVerificationEmailHtml: () => '<p/>' }));

import * as authService from '../../src/modules/auth/auth.service';
import { authenticate } from '../../src/middleware/authenticate';
import { clearAuthCache } from '../../src/middleware/tokenCache';

const use = (resolver: (c: FakeCall) => FakeResult | undefined) => {
  fake = createFakeSupabase((c) => resolver(c) ?? { data: null });
};

beforeEach(() => {
  vi.clearAllMocks();
  clearAuthCache();
  env.authTokenCacheTtlSeconds = 30;
  use(() => undefined);
  generateLink.mockResolvedValue({ data: { properties: { hashed_token: 'h' } }, error: null });
  deleteUser.mockResolvedValue({ error: null });
  sendEmail.mockResolvedValue(undefined);
});

describe('signup (AW-05, AW-08)', () => {
  it('provisions via the single RPC and does not fail if the verification email cannot be sent', async () => {
    createUser.mockResolvedValue({ data: { user: { id: 'u1' } }, error: null });
    use((c) => (c.table === 'provision_user_workspace' ? { data: true } : undefined));
    sendEmail.mockRejectedValue(new Error('resend down'));
    await expect(authService.signup('a@x.co', 'pw', 'A')).resolves.toMatchObject({ userId: 'u1' });
    expect(fake.calls.filter((c) => c.op === 'rpc' && c.table === 'provision_user_workspace')).toHaveLength(1);
    expect(deleteUser).not.toHaveBeenCalled();
  });

  it('rolls the auth user back when provisioning fails', async () => {
    createUser.mockResolvedValue({ data: { user: { id: 'u1' } }, error: null });
    use((c) => (c.table === 'provision_user_workspace' ? { error: { message: 'boom' } } : undefined));
    await expect(authService.signup('a@x.co', 'pw')).rejects.toMatchObject({ status: 500 });
    expect(deleteUser).toHaveBeenCalledWith('u1');
  });

  it('conceals an existing address on the public endpoint (generic success + notice email), but not for internal callers', async () => {
    createUser.mockResolvedValue({ data: { user: null }, error: { message: 'User already registered' } });
    const concealed = await authService.signup('a@x.co', 'pw', undefined, { concealExisting: true });
    expect(concealed.concealed).toBe(true);
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: 'a@x.co' }));
    await expect(authService.signup('a@x.co', 'pw')).rejects.toMatchObject({ status: 409, code: 'EMAIL_TAKEN' });
  });

  it('recognises the current Supabase Auth duplicate error (code email_exists), not only the old wording', async () => {
    createUser.mockResolvedValue({
      data: { user: null },
      error: { message: 'A user with this email address has already been registered', code: 'email_exists', status: 422 },
    });
    await expect(authService.signup('a@x.co', 'pw', undefined, { concealExisting: true })).resolves.toMatchObject({ concealed: true });
    await expect(authService.signup('a@x.co', 'pw')).rejects.toMatchObject({ status: 409, code: 'EMAIL_TAKEN' });
  });

  it('turns an Auth-side email validation failure into a 400, not a 500', async () => {
    createUser.mockResolvedValue({ data: { user: null }, error: { message: 'An email address is too long', code: 'validation_failed', status: 400 } });
    await expect(authService.signup('a@x.co', 'pw')).rejects.toMatchObject({ status: 400 });
  });
});

describe('auth schemas', () => {
  it('rejects addresses longer than RFC 5321 allows and trims surrounding whitespace', async () => {
    const { signupSchema } = await import('../../src/modules/auth/auth.schemas');
    const ok = signupSchema.safeParse({ email: '  a@x.co ', password: 'Str0ngPassw0rd!' });
    expect(ok.success && ok.data.email).toBe('a@x.co');
    expect(signupSchema.safeParse({ email: `${'a'.repeat(65)}@x.co`, password: 'Str0ngPassw0rd!' }).success).toBe(false);
    expect(signupSchema.safeParse({ email: `a@${'b'.repeat(250)}.co`, password: 'Str0ngPassw0rd!' }).success).toBe(false);
    expect(signupSchema.safeParse({ email: 'a@x.co', password: 'Str0ngPassw0rd!', displayName: '   ' }).success).toBe(false);
  });
});

describe('authenticate (AW-03, AW-05)', () => {
  const run = async (token = 't1', path = '/x') => {
    let err: any;
    const req: any = { headers: { authorization: `Bearer ${token}` }, baseUrl: '/api/v1', path };
    await authenticate(req, {} as any, (e?: unknown) => (err = e));
    return { err, req };
  };
  const profile = { id: 'u1', email: 'a@x.co', email_verified_at: '2026-01-01', deleted_at: null };

  it('verifies the token with Supabase once, then serves repeats from the cache while still reading the profile fresh', async () => {
    getUser.mockResolvedValue({ data: { user: { id: 'u1', email: 'a@x.co', app_metadata: { provider: 'email' } } }, error: null });
    use((c) => (c.table === 'users' ? { data: profile } : undefined));
    await run();
    await run();
    expect(getUser).toHaveBeenCalledTimes(1);
    expect(fake.calls.filter((c) => c.table === 'users' && c.op === 'select')).toHaveLength(2);
  });

  it('does not cache failed verifications, and caching can be disabled', async () => {
    getUser.mockResolvedValue({ data: { user: null }, error: { message: 'bad' } });
    expect((await run()).err).toMatchObject({ status: 401 });
    expect((await run()).err).toMatchObject({ status: 401 });
    expect(getUser).toHaveBeenCalledTimes(2);

    getUser.mockResolvedValue({ data: { user: { id: 'u1', email: 'a@x.co', app_metadata: { provider: 'email' } } }, error: null });
    use((c) => (c.table === 'users' ? { data: profile } : undefined));
    env.authTokenCacheTtlSeconds = 0;
    getUser.mockClear();
    await run('t2');
    await run('t2');
    expect(getUser).toHaveBeenCalledTimes(2);
  });

  it('self-heals a password user whose profile was never created', async () => {
    getUser.mockResolvedValue({ data: { user: { id: 'u9', email: 'n@x.co', app_metadata: { provider: 'email' } } }, error: null });
    let provisioned = false;
    use((c) => {
      if (c.table === 'provision_user_workspace') {
        provisioned = true;
        return { data: true };
      }
      if (c.table === 'users') return provisioned ? { data: { ...profile, id: 'u9' } } : { data: null, error: { message: 'no rows' } };
      return undefined;
    });
    const { err, req } = await run();
    expect(err).toBeUndefined();
    expect(req.user.id).toBe('u9');
  });
});
