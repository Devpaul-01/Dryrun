import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { API, BACKEND_LOG, LLM_STUB, PASSWORD, SUPABASE_URL, anonKey } from './env';

const SCRIPTS = require('node:path').resolve(__dirname, '../scripts') + '/';

export type Session = { access_token: string; refresh_token: string; expires_at: number; user: { id: string; email: string } };
export type TestUser = { email: string; password: string; session: Session; workspaceId: string };

/** Restart the backend process so its shared Supabase client has no user session (BUG-002). */
export function restartBackend(): void {
  execFileSync(`${SCRIPTS}restart-backend.sh`, { stdio: 'pipe', timeout: 60_000 });
}

function verificationTokens(): string[] {
  return readFileSync(BACKEND_LOG, 'utf8').match(/verify-email\?token=[0-9a-f]+/g) ?? [];
}


/** fetch with one retry when a pooled keep-alive socket points at a backend process we just restarted. */
async function f(url: string, init?: RequestInit): Promise<Response> {
  try { return await fetch(url, init); } catch (e: any) {
    if (!/other side closed|ECONNRESET|ECONNREFUSED|socket/i.test(String(e?.cause?.message ?? e?.message))) throw e;
    await new Promise((r) => setTimeout(r, 500));
    return fetch(url, init);
  }
}

export function uniqueEmail(tag: string): string {
  return `${tag}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@dryrun.test`;
}

async function json(res: Response) {
  const text = await res.text();
  try { return JSON.parse(text); } catch { return { raw: text }; }
}

/** Signup + email verification through the real backend API (console email provider). */
export async function signupAndVerify(email: string, displayName = 'E2E User'): Promise<void> {
  const before = verificationTokens().length;
  const res = await f(`${API}/auth/signup`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: PASSWORD, displayName }),
  });
  if (res.status !== 201 && res.status !== 200) throw new Error(`signup ${email} -> ${res.status} ${JSON.stringify(await json(res))}`);
  let tokens = verificationTokens();
  for (let i = 0; i < 40 && tokens.length === before; i++) { await new Promise((r) => setTimeout(r, 250)); tokens = verificationTokens(); }
  const token = tokens[tokens.length - 1].split('=')[1];
  const v = await f(`${API}/auth/verify-email`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }) });
  if (!v.ok) throw new Error(`verify ${email} -> ${v.status}`);
}

/** Password grant directly against Supabase Auth — does not touch the backend's shared client. */
export async function supabaseLogin(email: string, password = PASSWORD): Promise<Session> {
  const res = await f(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
    method: 'POST', headers: { apikey: anonKey(), 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  if (!res.ok) throw new Error(`supabase login ${email} -> ${res.status}`);
  return (await res.json()) as Session;
}

/** Login through the backend, exactly like the app does (POST /auth/login). */
export async function backendLogin(email: string, password = PASSWORD) {
  const res = await f(`${API}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
  return { status: res.status, body: await json(res) };
}

export async function api(token: string | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await f(`${API}${path}`, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: res.status, headers: res.headers, body: await json(res) };
}

/**
 * Create N verified users through the real API, then restart the backend and mint tokens directly from
 * Supabase Auth ("isolation mode"). This sidesteps BUG-002 so deeper workflows can be audited at all.
 */
export async function provisionIsolatedUsers(tags: string[]): Promise<TestUser[]> {
  const emails = tags.map(uniqueEmail);
  // Each verify-email call puts that user's session on the backend's shared client (BUG-002), which makes
  // the *next* signup fail with an RLS error — so the backend is restarted after every verification.
  restartBackend();
  for (const e of emails) { await signupAndVerify(e, `E2E ${e.split('-')[0]}`); restartBackend(); }
  const users: TestUser[] = [];
  for (const email of emails) {
    const session = await supabaseLogin(email);
    const me = await api(session.access_token, 'GET', '/auth/me');
    const workspaceId = me.body?.user?.current_workspace_id ?? me.body?.current_workspace_id ?? me.body?.workspace?.id ?? me.body?.workspaces?.[0]?.id;
    users.push({ email, password: PASSWORD, session, workspaceId });
  }
  return users;
}

export async function instantSetup(u: TestUser) {
  return api(u.session.access_token, 'POST', '/onboarding/instant-setup', {
    product_description: 'Dispatch scheduling software for small logistics companies',
    target_audience: 'Operations managers at 20-100 person trucking firms',
    tone_preference: 'skeptical',
  }, { 'x-workspace-id': u.workspaceId });
}

export async function createSession(u: TestUser, extra: Record<string, unknown> = {}) {
  return api(u.session.access_token, 'POST', '/sessions', { scenario_type: 'skeptic', ...extra }, { 'x-workspace-id': u.workspaceId });
}

/** Fault-injection control for the local LLM stand-in (not part of Dryrun). */
export async function llmMode(kind: 'normal' | 'malformed' | 'out_of_range' | 'http500' | 'http429' | 'slow', opts: { remaining?: number; delayMs?: number } = {}) {
  await fetch(`${LLM_STUB}/__mode`, { method: 'POST', body: JSON.stringify({ kind, ...opts }) });
}

export function psql(sql: string): string {
  return execFileSync('psql', ['-h', '127.0.0.1', '-p', '54322', '-U', 'postgres', '-d', 'dryrun', '-At', '-c', sql], { encoding: 'utf8' }).trim();
}
