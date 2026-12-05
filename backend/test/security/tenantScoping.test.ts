import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * AUDIT FIX (AW-15) — static backstop for tenant isolation.
 *
 * The API uses the service-role key (RLS is bypassed), so every query on a tenant-owned table must carry its
 * own tenant filter. This test scans request-path source (src/modules, src/middleware, src/lib — not background
 * workers, which act on trusted job payloads and are covered by their own tests) and fails when a query on a
 * tenant table has no workspace/user filter (or `forWorkspace` helper) in its statement.
 *
 * A query that is legitimately not tenant-scoped goes in ALLOWED below WITH a reason. The test also fails when an
 * allowance becomes stale, so the list cannot rot.
 */
const SRC = join(__dirname, '..', '..', 'src');

const TENANT_TABLES = [
  'practice_sessions', 'personas', 'playbooks', 'uploads', 'subscriptions', 'payment_transactions',
  'curriculum_plans', 'user_skill_trend', 'badges', 'practice_profiles', 'workspace_members', 'workspace_invites',
  'notifications_log', 'push_tokens', 'notification_preferences',
];

const TENANT_FILTER = /workspace_id|user_id|owner_user_id|practice_sessions\.|forWorkspace/;

/** `file::table` -> why an unscoped query is correct. */
const ALLOWED: Record<string, string> = {
  'modules/auth/auth.service.ts::subscriptions':
    'restores only the subscription ids recorded in this user\'s own deletion audit entry (ids come from a row keyed by the user)',
  'modules/billing/subscriptions.repo.ts::subscriptions':
    'system maintenance: reaps abandoned `incomplete` checkouts across all workspaces (called by a scheduled job only)',
  'modules/coaching/playbook.service.ts::playbooks':
    'public share link: looked up by an unguessable share_token and returns only the public columns',
  'modules/files/ingestion.ts::personas':
    'internal pipeline state transition keyed by ids from a trusted job payload / atomic RPC result, never from a request',
  'modules/notifications/notifications.service.ts::notifications_log':
    'system delivery bookkeeping on the row this same call just inserted for a given user',
  'modules/notifications/push.service.ts::push_tokens':
    'a push token identifies one device install and is globally unique; removed when Expo reports it dead',
};

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : [];
  });
}

export function unscopedQueries(text: string): { table: string; line: number }[] {
  const found: { table: string; line: number }[] = [];
  for (const m of text.matchAll(/\.from\('(\w+)'\)/g)) {
    const table = m[1];
    if (!TENANT_TABLES.includes(table)) continue;
    const end = text.indexOf(';', m.index! + m[0].length);
    const statement = text.slice(m.index!, end === -1 ? undefined : end);
    if (TENANT_FILTER.test(statement)) continue;
    found.push({ table, line: text.slice(0, m.index).split('\n').length });
  }
  return found;
}

function scan(): { key: string; line: number }[] {
  const files = [...walk(join(SRC, 'modules')), ...walk(join(SRC, 'middleware')), ...walk(join(SRC, 'lib'))];
  return files.flatMap((file) =>
    unscopedQueries(readFileSync(file, 'utf8')).map((q) => ({ key: `${relative(SRC, file)}::${q.table}`, line: q.line }))
  );
}

describe('tenant scoping guard (AW-15)', () => {
  const violations = scan();

  it('the scanner itself flags an id-only query and accepts a scoped one', () => {
    expect(unscopedQueries(`await supabaseAdmin().from('personas').select('*').eq('id', id).single();`)).toHaveLength(1);
    expect(unscopedQueries(`await supabaseAdmin().from('personas').select('*').eq('id', id).eq('workspace_id', w).single();`)).toHaveLength(0);
    expect(unscopedQueries(`await forWorkspace(ctx).table('personas').delete();`)).toHaveLength(0);
    expect(unscopedQueries(`await supabaseAdmin().from('session_messages').select('*').eq('id', id);`)).toHaveLength(0); // child table: out of scope
  });

  it('every request-path query on a tenant table carries a tenant filter, or is explicitly justified', () => {
    const unexplained = violations.filter((v) => !(v.key in ALLOWED));
    expect(unexplained, `Unscoped tenant-table queries (add .eq('workspace_id'/'user_id', …), use forWorkspace(), or justify in ALLOWED):\n${unexplained.map((v) => `${v.key} (line ${v.line})`).join('\n')}`).toEqual([]);
  });

  it('has no stale allowances', () => {
    const present = new Set(violations.map((v) => v.key));
    const stale = Object.keys(ALLOWED).filter((k) => !present.has(k));
    expect(stale).toEqual([]);
  });

  it('every allowance states a reason', () => {
    for (const [k, reason] of Object.entries(ALLOWED)) expect(reason.length, k).toBeGreaterThan(20);
  });
});
