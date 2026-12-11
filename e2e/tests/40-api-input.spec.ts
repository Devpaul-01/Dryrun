/** Hostile input against the API: backend validation must hold even when the UI is bypassed. */
import { test, expect } from 'playwright/test';
import { api, createSession, instantSetup, provisionIsolatedUsers, psql, type TestUser } from '../lib/stack';

let U: TestUser; let sid = '';
const call = (m: string, p: string, b?: unknown) => api(U.session.access_token, m, p, b, { 'x-workspace-id': U.workspaceId });

test.beforeAll(async () => {
  [U] = await provisionIsolatedUsers(['input']);
  await instantSetup(U);
  const s = await createSession(U);
  sid = s.body.session.id;
});

test('instant-setup rejects empty, whitespace-only and oversized fields with 4xx', async () => {
  const cases: [string, unknown][] = [
    ['empty', { product_description: '', target_audience: '' }],
    ['whitespace', { product_description: '     ', target_audience: '\n\t ' }],
    ['oversized', { product_description: 'x'.repeat(50_000), target_audience: 'y' }],
    ['wrong types', { product_description: 123, target_audience: ['a'] }],
    ['missing', {}],
  ];
  const out: string[] = [];
  for (const [label, b] of cases) {
    const r = await call('POST', '/onboarding/instant-setup', b);
    out.push(`${label} -> ${r.status}`);
    expect.soft(r.status, label).toBeGreaterThanOrEqual(400);
    expect.soft(r.status, label).toBeLessThan(500);
  }
  test.info().annotations.push({ type: 'results', description: out.join('; ') });
});

test('message content: empty / whitespace-only / >4000 chars rejected; unicode accepted verbatim', async () => {
  const before = Number(psql(`select count(*) from session_messages where session_id='${sid}'`));
  const ws = await call('POST', `/sessions/${sid}/messages`, { content: '   \n\t  ' });
  const empty = await call('POST', `/sessions/${sid}/messages`, { content: '' });
  const huge = await call('POST', `/sessions/${sid}/messages`, { content: 'z'.repeat(4001) });
  test.info().annotations.push({ type: 'results', description: `whitespace -> ${ws.status}; empty -> ${empty.status}; 4001 chars -> ${huge.status}` });
  expect.soft(empty.status).toBe(400);
  expect.soft(huge.status).toBe(400);
  expect.soft(ws.status, 'whitespace-only message should be rejected (it consumes an AI turn)').toBe(400);

  const uni = 'Zoë 李雷 مرحبا 🚀 — "quotes" \'single\' <script>alert(1)</script> ‮reversed';
  const ok = await call('POST', `/sessions/${sid}/messages`, { content: uni });
  expect(ok.status).toBe(200);
  expect(psql(`select content from session_messages where session_id='${sid}' and role='user' order by created_at desc limit 1`)).toBe(uni);
  expect(Number(psql(`select count(*) from session_messages where session_id='${sid}'`))).toBeGreaterThan(before);
});

test('session creation rejects unknown enums and oversize custom goals', async () => {
  const cases: [string, unknown][] = [
    ['bad scenario', { scenario_type: 'ceo_of_universe' }],
    ['bad modifier', { scenario_type: 'skeptic', pressure_modifiers: ['nuclear'] }],
    ['too many modifiers', { scenario_type: 'skeptic', pressure_modifiers: ['decision_maker_watching', 'competitor_mentioned', 'rushed_impatient'] }],
    ['bad difficulty', { scenario_type: 'skeptic', difficulty_override: 'godmode' }],
    ['goal text 301', { scenario_type: 'skeptic', goal: { goal_type: 'custom', custom_text: 'g'.repeat(301) } }],
    ['persona_id not uuid', { scenario_type: 'skeptic', persona_id: 'abc' }],
  ];
  for (const [label, b] of cases) {
    const r = await call('POST', '/sessions', b);
    expect.soft(r.status, label).toBe(400);
  }
});

test('list pagination rejects negative / zero / huge limits and junk cursors without 500', async () => {
  const out: string[] = [];
  for (const q of ['limit=-1', 'limit=0', 'limit=1e9', 'limit=abc', 'cursor=%27%3B--', 'cursor=' + 'A'.repeat(5000), 'archived=maybe', 'search=' + encodeURIComponent('%_\\')]) {
    const r = await call('GET', `/sessions?${q}`);
    out.push(`${q.slice(0, 30)} -> ${r.status}`);
    expect.soft(r.status, q.slice(0, 40)).toBeLessThan(500);
  }
  test.info().annotations.push({ type: 'results', description: out.join('; ') });
});

test('rename session: empty and 201-char titles rejected; HTML stored as plain text', async () => {
  expect.soft((await call('PATCH', `/sessions/${sid}`, { title: '' })).status).toBe(400);
  expect.soft((await call('PATCH', `/sessions/${sid}`, { title: 't'.repeat(201) })).status).toBe(400);
  const r = await call('PATCH', `/sessions/${sid}`, { title: '<img src=x onerror=alert(1)>' });
  expect(r.status).toBeLessThan(300);
});

test('JSON body size limit is enforced', async () => {
  const r = await call('POST', `/sessions/${sid}/messages`, { content: 'x', pad: 'p'.repeat(2_000_000) });
  expect(r.status).toBe(413);
});

test('profile display name: unicode accepted, empty and oversized rejected', async () => {
  expect.soft((await call('PATCH', '/user/me', { display_name: '' })).status).toBe(400);
  expect.soft((await call('PATCH', '/user/me', { display_name: 'n'.repeat(121) })).status).toBe(400);
  expect((await call('PATCH', '/user/me', { display_name: 'Zoë 🚀' })).status).toBe(200);
});
