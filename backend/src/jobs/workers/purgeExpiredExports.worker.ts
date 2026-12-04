import { supabaseAdmin } from '../../config/supabase';
import { STORAGE_BUCKET } from '../../modules/files/upload.service';
import { createLogger } from '../../config/logger';
import { EXPORT_LINK_TTL_SECONDS, EXPORT_PREFIX } from './exportUserData.worker';

const log = createLogger('purge-expired-exports-worker');
const LIST_PAGE = 100;

/**
 * AUDIT FIX (AW-10): generated exports contain a person's data and were never removed. The download
 * link lives 7 days, so anything older than the link lifetime (plus a day of slack) is deleted.
 * Deletion and listing results are checked; any failure fails the job so it is retried and alerted on.
 */
export async function purgeExpiredExportsHandler(): Promise<void> {
  const cutoff = Date.now() - (EXPORT_LINK_TTL_SECONDS + 24 * 60 * 60) * 1000;
  const bucket = supabaseAdmin().storage.from(STORAGE_BUCKET);
  let deleted = 0;
  let failure: string | null = null;

  for (;;) {
    // Always list from the start: each pass removes what it lists, so the next pass sees the next batch.
    const { data, error } = await bucket.list(EXPORT_PREFIX, { limit: LIST_PAGE, sortBy: { column: 'created_at', order: 'asc' } });
    if (error) throw new Error(`export purge: listing failed: ${error.message}`);
    const expired = (data ?? []).filter((f) => f.created_at && new Date(f.created_at).getTime() < cutoff);
    if (expired.length === 0) break;

    const { error: removeError } = await bucket.remove(expired.map((f) => `${EXPORT_PREFIX}/${f.name}`));
    if (removeError) {
      failure = removeError.message;
      break;
    }
    deleted += expired.length;
    // Oldest-first listing: a page that still holds non-expired files means nothing further is expired.
    if (expired.length < (data ?? []).length) break;
  }

  if (failure) throw new Error(`export purge: removing expired exports failed: ${failure}`);
  if (deleted > 0) log.info({ deleted }, 'Purged expired data exports');
}
