import { Job } from 'bullmq';
import { supabaseAdmin } from '../../config/supabase';
import { withRedisLock } from '../../lib/redisLock';
import { createLogger } from '../../config/logger';
import * as billingService from '../../modules/billing/billing.service';
import { ApiError } from '../../lib/apiError';

const log = createLogger('purge-soft-deleted-worker');
const GRACE_PERIOD_DAYS = 14;
const LOCK_TTL_MS = 5 * 60 * 1000; // 5 minutes — see the heartbeat note below for why a fixed TTL alone isn't the whole story

/**
 * Compliance-relevant job — failures here are alert-worthy, not just logged
 * (architecture doc §11.2). A narrow distributed lock prevents two worker
 * instances from double-processing the same purge batch.
 *
 * FIX (audit finding M4): the lock's TTL used to be a single fixed 5
 * minutes with no refresh — for each candidate user, this handler does a
 * full extra query for owned workspaces, then a further query PER owned
 * workspace for active-member count, before the actual delete (a genuine
 * N×M query pattern, entirely sequential, no batching). If a candidate
 * batch ever grew large enough that a full run exceeded 5 minutes, the
 * lock could expire mid-run, letting a second scheduled/retried
 * invocation start concurrently with the still-running first one — for a
 * job explicitly described as compliance-relevant, processing hard
 * account deletion. Fixed with a heartbeat: the lock's TTL is refreshed
 * after each candidate finishes processing, so its lifetime tracks actual
 * progress through the batch rather than a single fixed guess made
 * up front — a batch that's still making progress never loses its lock,
 * while a genuinely stuck/crashed run still releases the lock naturally
 * once LOCK_TTL_MS elapses with no refresh.
 */
export async function purgeSoftDeletedAccountsHandler(_job: Job): Promise<void> {
  const outcome = await withRedisLock(
    'purge-soft-deleted-accounts-lock',
    () => purgeBatch(),
    { ttlSeconds: LOCK_TTL_MS / 1000, heartbeatMs: 30_000 }
  );
  if (!outcome.acquired) return; // another instance is already purging
}

/**
 * AUDIT FIX (AW-01): the database side is one transaction (purge_account, migration 0023) that
 * removes owned workspaces and authored invites BEFORE the user row, so an owner is purged on the
 * first run. Every step is checked: a failure is logged as an alert, the account is retried on the
 * next run, and "Hard-purged" is only logged when it actually was. One bad account no longer
 * stops the rest of the batch, but the job still fails at the end so the failure is dead-lettered.
 */
async function purgeBatch(): Promise<void> {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - GRACE_PERIOD_DAYS);

  const { data: candidates, error } = await supabaseAdmin()
    .from('users')
    .select('id')
    .lt('deleted_at', cutoff.toISOString())
    .not('deleted_at', 'is', null)
    .limit(200);
  if (error) {
    log.error({ error }, 'ALERT: failed to query soft-deleted accounts for purge');
    throw error;
  }

  const failures: string[] = [];
  for (const user of candidates ?? []) {
    try {
      await purgeOne(user.id);
    } catch (err) {
      failures.push(user.id);
      log.error({ err, userId: user.id }, 'ALERT: failed to purge soft-deleted account — will retry on the next run');
    }
  }
  if (failures.length > 0) {
    throw new Error(`purge_soft_deleted_accounts: ${failures.length} account(s) failed to purge`);
  }
}

async function purgeOne(userId: string): Promise<void> {
  const { data: owned, error: ownedError } = await supabaseAdmin()
    .from('workspaces')
    .select('id')
    .eq('owner_user_id', userId);
  if (ownedError) throw ownedError;

  // Defensive: stop any provider-side recurring billing before the workspace rows disappear
  // (the normal path is DELETE /me cancelling it up front).
  for (const ws of owned ?? []) {
    try {
      await billingService.cancelSubscription(ws.id);
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 404)) throw err;
    }
  }

  const { error: purgeError } = await supabaseAdmin().rpc('purge_account', { p_user_id: userId });
  if (purgeError) {
    if (String(purgeError.message).includes('PURGE_BLOCKED')) {
      log.warn({ userId }, 'Skipping purge — user is still owner of a workspace with other active members');
      return;
    }
    throw purgeError;
  }

  // Remove the auth identity last; a user that is already gone is fine.
  const { error: authError } = await supabaseAdmin().auth.admin.deleteUser(userId);
  if (authError && !/not.?found/i.test(authError.message)) throw authError;

  log.info({ userId, workspaces: (owned ?? []).length }, 'Hard-purged soft-deleted account');
}
