/**
 * Authentication / authorization / IDOR audit at the API layer (isolation mode — see BUG-002).
 * Two independent users A and B. B must never read or mutate A's resources.
 */
import { test, expect } from 'playwright/test';
import { createHmac } from 'node:crypto';
import { API, API_ORIGIN } from '../lib/env';
import { api, createSession, instantSetup, provisionIsolatedUsers, psql, type TestUser } from '../lib/stack';

let A: TestUser, B: TestUser;
let aSession: string, aPersona: string;

test.beforeAll(async () => {
  [A, B] = await provisionIsolatedUsers(['authz-a', 'authz-b']);
  expect((await instantSetup(A)).status).toBe(200);
  expect((await instantSetup(B)).status).toBe(200);
  const s = await createSession(A, { goal: { goal_type: 'book_meeting' } });
  expect(s.status, JSON.stringify(s.body)).toBe(201);
  aSession = s.body.session?.id ?? s.body.id;
  const msg = await api(A.session.access_token, 'POST', `/sessions/${aSession}/messages`, { content: 'A private pitch: our margin is 63%.' }, { 'x-workspace-id': A.workspaceId });
  expect(msg.status).toBe(200);
  aPersona = psql(`select persona_id from practice_sessions where id='${aSession}'`);
});

const asB = (method: string, path: string, body?: unknown, ws?: string) =>
  api(B.session.access_token, method, path, body, { 'x-workspace-id': ws ?? B.workspaceId });

test('protected endpoints reject unauthenticated requests with 401', async () => {
  const endpoints: [string, string][] = [
    ['GET', '/auth/me'], ['GET', '/sessions'], ['POST', '/sessions'], ['GET', '/dashboard'], ['GET', '/personas'],
    ['GET', '/workspaces/current'], ['GET', '/billing/subscription'], ['POST', '/uploads/signed-url'], ['GET', '/notifications'],
    ['GET', '/user/export'], ['DELETE', '/user/me'], ['GET', '/admin/jobs'], ['GET', '/skill-trend'], ['GET', '/playbooks'],
  ];
  const results: string[] = [];
  for (const [m, p] of endpoints) {
    const r = await api(null, m, p, m === 'GET' || m === 'DELETE' ? undefined : {});
    results.push(`${m} ${p} -> ${r.status}`);
    expect.soft(r.status, `${m} ${p}`).toBe(401);
  }
  test.info().annotations.push({ type: 'results', description: results.join('; ') });
});

test('forged / tampered / alg=none tokens are rejected', async () => {
  const [h, p] = A.session.access_token.split('.');
  const forgedPayload = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p, 'base64url').toString()), sub: B.session.user.id })).toString('base64url');
  const wrongKey = `${h}.${forgedPayload}.${createHmac('sha256', 'not-the-secret').update(`${h}.${forgedPayload}`).digest('base64url')}`;
  const none = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${forgedPayload}.`;
  const swapped = `${h}.${forgedPayload}.${A.session.access_token.split('.')[2]}`;
  for (const [label, tok] of [['wrong-key', wrongKey], ['alg-none', none], ['payload-swapped', swapped], ['garbage', 'abc.def.ghi']]) {
    const r = await api(tok, 'GET', '/auth/me');
    expect.soft(r.status, label).toBe(401);
  }
});

test('user B cannot read, mutate, end, export or delete user A\'s session (IDOR)', async () => {
  const probes: [string, string, unknown?][] = [
    ['GET', `/sessions/${aSession}`], ['GET', `/sessions/${aSession}/messages`], ['GET', `/sessions/${aSession}/replay`],
    ['GET', `/sessions/${aSession}/export`], ['GET', `/sessions/${aSession}/debrief`], ['GET', `/sessions/${aSession}/comparison`],
    ['POST', `/sessions/${aSession}/messages`, { content: 'B injecting into A' }], ['PATCH', `/sessions/${aSession}`, { title: 'pwned by B' }],
    ['POST', `/sessions/${aSession}/goal`, { goal_type: 'book_meeting' }], ['POST', `/sessions/${aSession}/archive`, {}],
    ['POST', `/sessions/${aSession}/retry`, {}], ['POST', `/sessions/${aSession}/end`, {}], ['DELETE', `/sessions/${aSession}`],
  ];
  const leaks: string[] = [];
  for (const [m, p, b] of probes) {
    const r = await asB(m, p, b);
    if (r.status < 400) leaks.push(`${m} ${p} -> ${r.status} ${JSON.stringify(r.body).slice(0, 160)}`);
    expect.soft(JSON.stringify(r.body)).not.toContain('63%');
  }
  expect(leaks, leaks.join('\n')).toEqual([]);
  // A's data must be intact afterwards
  expect(psql(`select status || '|' || title from practice_sessions where id='${aSession}'`)).not.toContain('pwned');
  expect(psql(`select count(*) from session_messages where session_id='${aSession}' and content like '%B injecting%'`)).toBe('0');
});

test('user B cannot use user A\'s workspace via the x-workspace-id header', async () => {
  for (const p of ['/sessions', '/dashboard', '/personas', '/workspaces/current', '/workspaces/current/members', '/billing/subscription']) {
    const r = await asB('GET', p, undefined, A.workspaceId);
    expect.soft(r.status, p).toBe(403);
  }
  const create = await asB('POST', '/sessions', { scenario_type: 'skeptic' }, A.workspaceId);
  expect(create.status).toBe(403);
});

test('user B cannot read/patch/delete A\'s persona, nor start a session with it', async () => {
  expect.soft((await asB('GET', `/personas/${aPersona}`)).status).toBeGreaterThanOrEqual(400);
  expect.soft((await asB('PATCH', `/personas/${aPersona}`, { name: 'pwned' })).status).toBeGreaterThanOrEqual(400);
  const s = await asB('POST', '/sessions', { scenario_type: 'skeptic', persona_id: aPersona });
  expect.soft(s.status, `start session with foreign persona -> ${s.status} ${JSON.stringify(s.body).slice(0, 200)}`).toBeGreaterThanOrEqual(400);
  expect.soft((await asB('DELETE', `/personas/${aPersona}`)).status).toBeGreaterThanOrEqual(400);
  expect(psql(`select name from personas where id='${aPersona}' and deleted_at is null`)).not.toBe('pwned');
});

test('regular users cannot reach admin endpoints', async () => {
  for (const [m, p, b] of [['GET', '/admin/jobs'], ['GET', '/admin/audit-log'], ['PATCH', '/admin/system-config/payment_enforcement_enabled', { value: true }], ['GET', `/admin/workspaces/${A.workspaceId}`]] as const) {
    const r = await asB(m, p, b);
    expect.soft(r.status, `${m} ${p}`).toBe(403);
  }
});

test('malformed identifiers return 4xx, not 500', async () => {
  const bad = ['not-a-uuid', '00000000-0000-0000-0000-000000000000', "1' OR '1'='1", '%00', '..%2F..%2Fetc%2Fpasswd'];
  const out: string[] = [];
  for (const id of bad) {
    for (const p of [`/sessions/${id}`, `/sessions/${id}/messages`, `/personas/${id}`]) {
      const r = await asB('GET', p);
      out.push(`${p} -> ${r.status}`);
      expect.soft(r.status, p).toBeLessThan(500);
      expect.soft(JSON.stringify(r.body), p).not.toMatch(/stack|at .*\.js:\d+|syntax error|postgres/i);
    }
  }
  test.info().annotations.push({ type: 'results', description: out.join('; ') });
});

test('Supabase send-email hook rejects unsigned and wrongly-signed calls', async () => {
  const body = JSON.stringify({ user: { email: 'victim@dryrun.test' }, email_data: { token_hash: 'x', email_action_type: 'recovery' } });
  const unsigned = await fetch(`${API}/auth/email-hook`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  expect.soft(unsigned.status).toBeGreaterThanOrEqual(400);
  const badSig = await fetch(`${API}/auth/email-hook`, {
    method: 'POST', body,
    headers: { 'content-type': 'application/json', 'webhook-id': 'msg_1', 'webhook-timestamp': String(Math.floor(Date.now() / 1000)), 'webhook-signature': 'v1,' + Buffer.from('nope').toString('base64') },
  });
  expect(badSig.status).toBeGreaterThanOrEqual(400);
});

test('payment webhook rejects missing / wrong verif-hash', async () => {
  const body = JSON.stringify({ event: 'charge.completed', data: { id: 999, tx_ref: 'forged', status: 'successful', amount: 99, currency: 'USD' } });
  const none = await fetch(`${API}/billing/webhooks/flutterwave`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  const wrong = await fetch(`${API}/billing/webhooks/flutterwave`, { method: 'POST', headers: { 'content-type': 'application/json', 'verif-hash': 'guess' }, body });
  expect.soft(none.status).toBe(401);
  expect.soft(wrong.status).toBe(401);
  expect(psql(`select count(*) from webhook_events where payload::text like '%forged%'`)).toBe('0');
});

test('CORS does not reflect arbitrary origins and errors do not leak internals', async () => {
  const evil = await fetch(`${API}/billing/plans`, { headers: { origin: 'https://evil.example' } });
  const acao = evil.headers.get('access-control-allow-origin');
  test.info().annotations.push({ type: 'cors', description: `evil origin -> status ${evil.status}, ACAO=${acao}, body=${(await evil.text()).slice(0, 200)}` });
  expect.soft(acao).not.toBe('https://evil.example');
  expect.soft(acao).not.toBe('*');
  expect.soft(evil.status, 'disallowed CORS origin should not surface as a 5xx').toBeLessThan(500);

  const badJson = await fetch(`${API}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"email": "x", ' });
  const txt = await badJson.text();
  expect.soft(badJson.status).toBe(400);
  expect.soft(txt).not.toMatch(/at .*node_modules|stack/i);

  const root = await fetch(`${API_ORIGIN}/health`);
  expect.soft(root.headers.get('x-powered-by')).toBeNull();
});
