import { supabaseAdmin } from '../config/supabase';

/**
 * AUDIT FIX (AW-15): a scoped data-access layer.
 *
 * The API talks to Postgres with the service-role key, which bypasses RLS, so tenant isolation is an
 * application-level rule. Instead of every call site remembering `.eq('workspace_id', …)`, request-path code can
 * obtain a handle that applies the tenant filter itself:
 *
 *   const db = forWorkspace({ workspaceId, userId });
 *   await db.table('practice_sessions').delete().eq('id', sessionId);   // workspace_id AND user_id applied
 *   await db.table('personas').insert({ name });                         // workspace_id forced; a spoofed value is overwritten
 *
 * `test/security/tenantScoping.test.ts` is the backstop: it scans request-path source for tenant tables queried
 * without a tenant filter (or this helper) and fails on any that is not explicitly justified.
 */
export interface TenantContext {
  workspaceId: string;
  /** When set, tables that carry a user_id column are additionally restricted to this user. */
  userId?: string;
}

/** Tables with a workspace_id column. */
export const WORKSPACE_SCOPED_TABLES = [
  'practice_sessions',
  'personas',
  'playbooks',
  'uploads',
  'subscriptions',
  'payment_transactions',
  'curriculum_plans',
  'user_skill_trend',
  'badges',
  'practice_profiles',
  'workspace_members',
  'workspace_invites',
] as const;
export type WorkspaceScopedTable = (typeof WORKSPACE_SCOPED_TABLES)[number];

/** Subset that also carries a user_id owner column. */
const USER_OWNED_TABLES = new Set<string>(['practice_sessions', 'uploads', 'curriculum_plans', 'user_skill_trend', 'badges', 'practice_profiles']);

export function forWorkspace(ctx: TenantContext) {
  if (!ctx.workspaceId) throw new Error('forWorkspace requires a workspaceId');

  const apply = <Q extends { eq: (c: string, v: string) => Q }>(table: string, q: Q, { owner }: { owner: boolean }): Q => {
    let scoped = q.eq('workspace_id', ctx.workspaceId);
    if (owner && ctx.userId && USER_OWNED_TABLES.has(table)) scoped = scoped.eq('user_id', ctx.userId);
    return scoped;
  };

  return {
    table(name: WorkspaceScopedTable) {
      const from = () => supabaseAdmin().from(name);
      return {
        /** Reads rows of this tenant only (and of this user for user-owned tables when `userId` was given). */
        select: (columns = '*', options?: { count?: 'exact' | 'planned' | 'estimated'; head?: boolean }) =>
          apply(name, from().select(columns, options) as any, { owner: true }) as ReturnType<ReturnType<typeof from>['select']>,
        update: (values: Record<string, unknown>) => apply(name, from().update(values) as any, { owner: true }) as ReturnType<ReturnType<typeof from>['update']>,
        delete: () => apply(name, from().delete() as any, { owner: true }) as ReturnType<ReturnType<typeof from>['delete']>,
        /** workspace_id (and user_id for user-owned tables) are set from the context, overriding any value in the payload. */
        insert: (values: Record<string, unknown> | Record<string, unknown>[]) => {
          const stamp = (row: Record<string, unknown>) => ({
            ...row,
            workspace_id: ctx.workspaceId,
            ...(ctx.userId && USER_OWNED_TABLES.has(name) ? { user_id: ctx.userId } : {}),
          });
          return from().insert(Array.isArray(values) ? values.map(stamp) : stamp(values));
        },
      };
    },
  };
}
