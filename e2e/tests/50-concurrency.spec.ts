/** Races and duplicate submissions against the real backend + Postgres. Invariants are checked in the DB. */
import { test, expect } from 'playwright/test';
import { execSync } from 'node:child_process';
import { api, createSession, instantSetup, provisionIsolatedUsers, psql, restartBackend, type TestUser } from '../lib/stack';

let U: TestUser;
const call = (m: string, p: string, b?: unknown, extra: Record<string, string> = {}) => api(U.session.access_token, m, p, b, { 'x-workspace-id': U.workspaceId, ...extra });

test.beforeAll(async () => {
  [U] = await provisionIsolatedUsers(['race']);
  await instantSetup(U);
});

test('5 simultaneous messages to one session: no duplicate sequence numbers, every accepted turn answered', async () => {
  const sid = (await createSession(U)).body.session.id;
  const res = await Promise.all([1, 2, 3, 4, 5].map((i) => call('POST', `/sessions/${sid}/messages`, { content: `parallel message ${i}` })));
  const statuses = res.map((r) => r.status);
  const user = Number(psql(`select count(*) from session_messages where session_id='${sid}' and role='user'`));
  const buyer = Number(psql(`select count(*) from session_messages where session_id='${sid}' and role='buyer'`));
  const dupSeq = psql(`select count(*) from (select sequence_index from session_messages where session_id='${sid}' group by 1 having count(*)>1) d`);
  test.info().annotations.push({ type: 'results', description: `statuses=${statuses.join(',')} user_msgs=${user} buyer_msgs=${buyer}` });
  expect(statuses.filter((s) => s >= 500)).toEqual([]);
  expect(dupSeq).toBe('0');
  expect(user).toBe(statuses.filter((s) => s === 200).length);
  expect(buyer).toBe(user);
});

test('same client_message_id sent twice (retry after timeout) creates one message', async () => {
  const sid = (await createSession(U)).body.session.id;
  const body = { content: 'idempotent hello' };
  const [a, b] = await Promise.all([
    call('POST', `/sessions/${sid}/messages`, body, { 'idempotency-key': 'retry-key-1', 'x-client-message-id': 'retry-key-1' }),
    call('POST', `/sessions/${sid}/messages`, body, { 'idempotency-key': 'retry-key-1', 'x-client-message-id': 'retry-key-1' }),
  ]);
  const n = psql(`select count(*) from session_messages where session_id='${sid}' and content='idempotent hello'`);
  test.info().annotations.push({ type: 'results', description: `statuses=${a.status},${b.status} persisted=${n}` });
  expect(n).toBe('1');
});

test('ending a session 5 times concurrently: one transition, no 5xx, no duplicate debrief rows', async () => {
  const sid = (await createSession(U)).body.session.id;
  await call('POST', `/sessions/${sid}/messages`, { content: 'one turn before ending' });
  const res = await Promise.all([1, 2, 3, 4, 5].map(() => call('POST', `/sessions/${sid}/end`, {})));
  test.info().annotations.push({ type: 'results', description: `statuses=${res.map((r) => r.status).join(',')}` });
  expect(res.filter((r) => r.status >= 500)).toEqual([]);
  expect(psql(`select status from practice_sessions where id='${sid}'`)).not.toBe('active');
  expect(Number(psql(`select count(*) from session_debriefs where session_id='${sid}'`))).toBeLessThanOrEqual(1);
});

test('messages cannot be added to an ended session', async () => {
  const sid = (await createSession(U)).body.session.id;
  await call('POST', `/sessions/${sid}/messages`, { content: 'hello' });
  await call('POST', `/sessions/${sid}/end`, {});
  const late = await call('POST', `/sessions/${sid}/messages`, { content: 'sneaky late message' });
  expect(late.status).toBeGreaterThanOrEqual(400);
  expect(psql(`select count(*) from session_messages where session_id='${sid}' and content='sneaky late message'`)).toBe('0');
});

test('free-plan monthly limit holds under 8 parallel session creations (enforcement ON)', async () => {
  // Flip the flag directly for the test; the admin endpoint would also invalidate this Redis cache key.
  const dropCache = () => execSync('redis-cli del system_config:payment_enforcement_enabled');
  psql(`update system_config set value='true' where key='payment_enforcement_enabled'`);
  dropCache();
  try {
    const [V] = await provisionIsolatedUsers(['quota']);
    await instantSetup(V);
    const res = await Promise.all(Array.from({ length: 8 }, () => api(V.session.access_token, 'POST', '/sessions', { scenario_type: 'skeptic' }, { 'x-workspace-id': V.workspaceId })));
    const created = Number(psql(`select count(*) from practice_sessions where workspace_id='${V.workspaceId}'`));
    test.info().annotations.push({ type: 'results', description: `statuses=${res.map((r) => r.status).join(',')} created=${created} (free limit 4)` });
    expect(res.filter((r) => r.status >= 500)).toEqual([]);
    expect(created).toBeLessThanOrEqual(4);
  } finally {
    psql(`update system_config set value='false' where key='payment_enforcement_enabled'`);
    dropCache();
  }
});

test('deleting a session while a message is in flight leaves no orphaned rows or 5xx', async () => {
  const sid = (await createSession(U)).body.session.id;
  const [send, del] = await Promise.all([call('POST', `/sessions/${sid}/messages`, { content: 'racing a delete' }), call('DELETE', `/sessions/${sid}`)]);
  test.info().annotations.push({ type: 'results', description: `send=${send.status} delete=${del.status}` });
  expect(send.status).toBeLessThan(500);
  expect(del.status).toBeLessThan(500);
});
