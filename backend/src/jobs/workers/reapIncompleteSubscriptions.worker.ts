import { createLogger } from '../../config/logger';
import { reapStaleIncompleteSubscriptions } from '../../modules/billing/subscriptions.repo';

const log = createLogger('reap-incomplete-subscriptions');

/**
 * AUDIT FIX (BL-01): every checkout inserts an `incomplete` subscription row
 * and nothing ever removed the abandoned ones. They no longer affect plan
 * resolution (subscriptions.repo.ts ignores them) but they accumulate, so
 * this hourly maintenance job deletes the ones older than 24h. A payment
 * webhook for a checkout normally arrives within minutes, well inside that
 * window.
 */
export async function reapIncompleteSubscriptionsHandler(): Promise<void> {
  const removed = await reapStaleIncompleteSubscriptions(24);
  if (removed > 0) log.info({ removed }, 'Removed abandoned incomplete subscriptions');
}
