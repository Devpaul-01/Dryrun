import { Job } from 'bullmq';
import { checkPushReceipts } from '../../modules/notifications/push.service';
import { createLogger } from '../../config/logger';

const log = createLogger('check-push-receipts-worker');

/** JC-07: resolves Expo push tickets into receipts and removes dead device tokens. */
export async function checkPushReceiptsHandler(_job?: Job): Promise<void> {
  const result = await checkPushReceipts();
  if (result.checked || result.removedTokens || result.expired) log.info(result, 'Checked push receipts');
}
