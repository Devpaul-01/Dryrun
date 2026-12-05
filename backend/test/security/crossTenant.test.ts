import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeSupabase, FakeCall, FakeResult } from '../helpers/fakeSupabase';

/**
 * AUDIT FIX (AW-15): cross-tenant behaviour tests. A tiny in-memory "database" applies the filters each query
 * carries, so a request authenticated for workspace B that names a row belonging to workspace A only gets an
 * answer if the code actually scoped its query. (Against the real service-role client a missing filter would
 * silently succeed — that is exactly what these tests catch.)
 */
type Row = Record<string, any>;
const WS_A = 'ws-a';
const WS_B = 'ws-b';
const USER_A = 'user-a';
const USER_B = 'user-b';

let tables: Record<string, Row[]>;
let fake = createFakeSupabase(() => ({ data: null }));

function matches(row: Row, filters: FakeCall['filters']): boolean {
  return filters.every(([op, col, val]) => {
    const v = row[col];
    switch (op) {
      case 'eq': return v === val;
      case 'neq': return v !== val;
      case 'in': return Array.isArray(val) && val.includes(v);
      case 'is': return val === null ? v == null : v === val;
      default: return true; // order/limit/range filters do not affect ownership
    }
  });
}

function resolver(c: FakeCall): FakeResult {
  if (c.op === 'rpc') return { data: null };
  const rows = (tables[c.table] ?? []).filter((r) => matches(r, c.filters));
  if (c.op === 'select') {
    if (c.single) return rows[0] ? { data: rows[0] } : { data: null, error: c.single === 'single' ? { message: 'no rows', code: 'PGRST116' } : null };
    return { data: rows, count: rows.length };
  }
  if (c.op === 'update') {
    rows.forEach((r) => Object.assign(r, c.payload));
    return { data: c.single ? (rows[0] ?? null) : rows.map((r) => ({ id: r.id })) };
  }
  if (c.op === 'delete') {
    tables[c.table] = (tables[c.table] ?? []).filter((r) => !rows.includes(r));
    return { data: rows.map((r) => ({ id: r.id })) };
  }
  return { data: null };
}

vi.mock('../../src/config/supabase', () => ({ supabaseAdmin: () => fake.client }));
vi.mock('../../src/config/env', () => ({ env: { logLevel: 'silent', isProduction: false, nodeEnv: 'test', defaults: {} } }));
vi.mock('../../src/modules/analytics/analytics.service', () => ({ trackEvent: vi.fn() }));
vi.mock('../../src/config/cache', () => ({
  invalidateTag: vi.fn(), invalidate: vi.fn(), cached: async (_k: string, _o: unknown, fn: () => unknown) => fn(),
  cacheKeys: { dashboard: () => 'd' }, cacheTags: { sessionsUserWorkspace: () => 't' },
}));
vi.mock('../../src/jobs/queues', () => ({ enqueue: vi.fn() }));
vi.mock('../../src/lib/redisLock', () => ({ withRedisLock: async (_k: string, fn: () => unknown) => ({ acquired: true, value: await fn() }) }));
vi.mock('../../src/modules/ai/ai.service', () => ({ generateBuyerReply: vi.fn(), generatePersona: vi.fn(), generateDebrief: vi.fn(), generateSkillScores: vi.fn() }));
vi.mock('../../src/modules/billing/entitlements', () => ({ getSessionQuota: vi.fn(), resolveEntitlementContext: vi.fn() }));
vi.mock('../../src/modules/billing/providers/flutterwave.provider', () => ({ flutterwaveProvider: { name: 'flutterwave' } }));
vi.mock('../../src/realtime/channels', () => ({ publishStatus: vi.fn() }));

import * as sessions from '../../src/modules/practice/session.service';
import * as personas from '../../src/modules/practice/persona.service';
import * as playbooks from '../../src/modules/coaching/playbook.service';
import * as uploads from '../../src/modules/files/upload.service';
import * as debrief from '../../src/modules/coaching/debrief.service';
import * as billing from '../../src/modules/billing/billing.service';
import { forWorkspace } from '../../src/lib/scopedDb';

beforeEach(() => {
  tables = {
    practice_sessions: [{ id: 's1', workspace_id: WS_A, user_id: USER_A, status: 'active', title: 'T' }],
    personas: [{ id: 'p1', workspace_id: WS_A, deleted_at: null, name: 'P' }],
    playbooks: [{ id: 'pb1', workspace_id: WS_A, share_token: null, current_version_id: null }],
    uploads: [{ id: 'u1', workspace_id: WS_A, user_id: USER_A, status: 'uploaded', storage_path: 'x', size_bytes: 1, purpose: 'x' }],
    session_debriefs: [{ session_id: 's1', strength: 's' }],
    subscriptions: [{ id: 'sub1', workspace_id: WS_A, status: 'active', canceled_at: null, plan_id: 'pl' }],
  };
  fake = createFakeSupabase(resolver);
});

const notFoundish = /not found|forbidden|NOT_FOUND|FORBIDDEN/i;

describe('a user acting inside workspace B cannot reach workspace A\'s rows by id (AW-15)', () => {
  it('sessions: get / rename / archive / delete / end', async () => {
    await expect(sessions.getSessionById('s1', WS_B, USER_A)).rejects.toThrow(notFoundish);
    await expect(sessions.renameSession('s1', WS_B, USER_A, 'x')).rejects.toThrow(notFoundish);
    await expect(sessions.setArchived('s1', WS_B, USER_A, true)).rejects.toThrow(notFoundish);
    await expect(sessions.deleteSession('s1', WS_B, USER_A)).rejects.toThrow(notFoundish);
    await expect(sessions.endSession('s1', WS_B, USER_A)).rejects.toThrow(notFoundish);
    expect(tables.practice_sessions).toHaveLength(1);
    expect(tables.practice_sessions[0].title).toBe('T');
  });

  it('sessions: another USER in the SAME workspace is refused too', async () => {
    await expect(sessions.deleteSession('s1', WS_A, USER_B)).rejects.toMatchObject({ status: 403 });
    expect(tables.practice_sessions).toHaveLength(1);
  });

  it('the owner can still delete their own session (the filters are not too strict)', async () => {
    await sessions.deleteSession('s1', WS_A, USER_A);
    expect(tables.practice_sessions).toHaveLength(0);
  });

  it('personas: get / update / delete', async () => {
    await expect(personas.getPersonaById('p1', WS_B)).rejects.toThrow(notFoundish);
    await expect(personas.updatePersona('p1', WS_B, { name: 'hacked' })).rejects.toThrow(notFoundish);
    await expect(personas.deletePersona('p1', WS_B)).rejects.toThrow(notFoundish);
    expect(tables.personas[0]).toMatchObject({ name: 'P', deleted_at: null });
  });

  it('playbooks: get / versions / share / revoke', async () => {
    await expect(playbooks.getPlaybookById('pb1', WS_B)).rejects.toThrow(notFoundish);
    await expect(playbooks.listPlaybookVersions('pb1', WS_B)).rejects.toThrow(notFoundish);
    await expect(playbooks.sharePlaybook('pb1', WS_B, true)).rejects.toThrow(notFoundish);
    await expect(playbooks.revokeShare('pb1', WS_B)).rejects.toThrow(notFoundish);
    expect(tables.playbooks[0].share_token).toBeNull();
  });

  it('uploads: get / complete / delete', async () => {
    await expect(uploads.getUpload('u1', WS_B, USER_A)).rejects.toThrow(notFoundish);
    await expect(uploads.completeUpload('u1', WS_B, USER_A)).rejects.toThrow(notFoundish);
    await expect(uploads.deleteUpload('u1', WS_B, USER_A)).rejects.toThrow(notFoundish);
    expect(tables.uploads).toHaveLength(1);
    expect(tables.uploads[0].status).toBe('uploaded');
  });

  it('debrief and replay need the owning workspace AND user', async () => {
    await expect(debrief.getDebrief('s1', WS_B, USER_A)).rejects.toThrow(notFoundish);
    await expect(debrief.getReplay('s1', WS_B, USER_A)).rejects.toThrow(notFoundish);
    await expect(debrief.exportSessionData('s1', WS_B, USER_A)).rejects.toThrow(notFoundish);
    await expect(debrief.getDebrief('s1', WS_A, USER_B)).rejects.toMatchObject({ status: 403 });
  });

  it('billing: cancel / reactivate / change-plan on another workspace find nothing to act on', async () => {
    await expect(billing.cancelSubscription(WS_B)).rejects.toThrow();
    await expect(billing.reactivateSubscription(WS_B)).rejects.toThrow();
    await expect(billing.changePlan(WS_B, 'pro', USER_A)).rejects.toThrow();
    expect(tables.subscriptions[0].canceled_at).toBeNull();
  });
});

describe('forWorkspace helper (AW-15)', () => {
  it('applies workspace and user filters to select/update/delete', async () => {
    const db = forWorkspace({ workspaceId: WS_B, userId: USER_B });
    await db.table('practice_sessions').select('*').eq('id', 's1');
    await db.table('practice_sessions').update({ title: 'x' }).eq('id', 's1');
    await db.table('practice_sessions').delete().eq('id', 's1');
    for (const call of fake.calls) {
      expect(call.filters).toContainEqual(['eq', 'workspace_id', WS_B]);
      expect(call.filters).toContainEqual(['eq', 'user_id', USER_B]);
    }
    expect(tables.practice_sessions).toHaveLength(1);
  });

  it('does not add user_id to tables without an owner column', async () => {
    await forWorkspace({ workspaceId: WS_A, userId: USER_A }).table('personas').select('*');
    expect(fake.calls[0].filters).toContainEqual(['eq', 'workspace_id', WS_A]);
    expect(fake.calls[0].filters.some((f) => f[1] === 'user_id')).toBe(false);
  });

  it('inserts are stamped with the context and a spoofed workspace_id is overwritten', async () => {
    await forWorkspace({ workspaceId: WS_B, userId: USER_B }).table('uploads').insert({ workspace_id: WS_A, user_id: USER_A, purpose: 'x' });
    expect(fake.calls[0].payload).toMatchObject({ workspace_id: WS_B, user_id: USER_B });
  });

  it('refuses to build a handle without a workspace', () => {
    expect(() => forWorkspace({ workspaceId: '' })).toThrow();
  });
});
