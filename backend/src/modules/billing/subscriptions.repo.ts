import { supabaseAdmin } from '../../config/supabase';

/**
 * Subscription lookups shared by entitlements and the billing service.
 *
 * AUDIT FIX (BL-01): previously every caller picked "the newest subscription
 * row, whatever its status". Every checkout inserts a new `incomplete` row,
 * so a paying workspace that merely started (or abandoned, or double
 * clicked) a checkout resolved to the free plan, and cancel / reactivate /
 * change-plan acted on the wrong row. `incomplete` rows are pending
 * checkouts, not subscriptions: they must never shadow a live one.
 */

/** Statuses that mean "this workspace has (or had until recently) a paid subscription in force". */
export const LIVE_STATUSES = ['active', 'past_due'] as const;

type SubscriptionColumns = string;

/**
 * The workspace's live subscription: its `active` row if there is one
 * (migration 0014 guarantees at most one), otherwise its newest `past_due`
 * row. Returns null when the workspace has no live subscription.
 */
export async function getLiveSubscription<T = Record<string, any>>(
  workspaceId: string,
  columns: SubscriptionColumns = '*'
): Promise<T | null> {
  const { data, error } = await supabaseAdmin()
    .from('subscriptions')
    .select(columns)
    .eq('workspace_id', workspaceId)
    .in('status', [...LIVE_STATUSES])
    .order('created_at', { ascending: false })
    .limit(5);
  if (error) throw error;
  const rows = (data ?? []) as unknown as Array<Record<string, any>>;
  const live = rows.find((r) => r.status === 'active') ?? rows[0] ?? null;
  return live as T | null;
}

/**
 * The subscription to *display*: the live one if present, otherwise the most
 * recent finished one (e.g. `canceled`, so the UI can say "your plan ended").
 * Pending (`incomplete`) checkouts are never returned.
 */
export async function getDisplaySubscription(workspaceId: string) {
  const live = await getLiveSubscription<Record<string, any>>(workspaceId, '*, plans!subscriptions_plan_id_fkey(*)');
  if (live) return live;

  const { data, error } = await supabaseAdmin()
    .from('subscriptions')
    .select('*, plans!subscriptions_plan_id_fkey(*)')
    .eq('workspace_id', workspaceId)
    .neq('status', 'incomplete')
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return data ?? null;
}

/** Deletes `incomplete` subscription rows (abandoned checkouts) older than `olderThanHours`. Returns rows removed. */
export async function reapStaleIncompleteSubscriptions(olderThanHours = 24): Promise<number> {
  const cutoff = new Date(Date.now() - olderThanHours * 60 * 60 * 1000).toISOString();
  const { data, error } = await supabaseAdmin()
    .from('subscriptions')
    .delete()
    .eq('status', 'incomplete')
    .lt('created_at', cutoff)
    .select('id');
  if (error) throw error;
  return data?.length ?? 0;
}
