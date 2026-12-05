import { Job } from 'bullmq';
import { supabaseAdmin } from '../../config/supabase';
import { STORAGE_BUCKET } from '../../modules/files/upload.service';
import { failSourcesForUpload } from '../../modules/files/ingestion';
import { createLogger } from '../../config/logger';

const log = createLogger('purge-orphaned-uploads-worker');
const HOUR = 60 * 60 * 1000;
const ORPHAN_TTL_HOURS = 24; // signed URL issued, never completed
const STUCK_TTL_HOURS = 24; // completed but never finished scanning/processing
const FAILED_TTL_DAYS = 7; // rejected / scan_error: kept briefly (user retry, support), then removed

/**
 * AUDIT FIX (PF-09): previously only `status = 'uploaded'` rows were purged. Failed uploads, scan-error
 * uploads and uploads stuck in `processing` kept their storage objects forever, and the purge ignored
 * every error. Now each class is handled, a DB row is deleted only after its object was removed, one bad
 * row does not stop the rest, and the job fails at the end if anything could not be cleaned up.
 */
export async function purgeOrphanedUploadsHandler(_job: Job): Promise<void> {
  const now = Date.now();
  const iso = (ms: number) => new Date(now - ms).toISOString();
  let failures = 0;
  let purged = 0;

  // 1. Stuck in 'processing': fail them (and any persona waiting on them) so they become purgeable.
  const { data: stuck, error: stuckError } = await supabaseAdmin()
    .from('uploads')
    .select('id')
    .eq('status', 'processing')
    .lt('updated_at', iso(STUCK_TTL_HOURS * HOUR));
  if (stuckError) throw new Error(`purge: listing stuck uploads failed: ${stuckError.message}`);
  for (const u of stuck ?? []) {
    try {
      const { error } = await supabaseAdmin().from('uploads').update({ status: 'failed', av_scan_status: 'scan_error' }).eq('id', u.id).eq('status', 'processing');
      if (error) throw new Error(error.message);
      await failSourcesForUpload(u.id, 'That file took too long to process. Please upload it again.');
    } catch (err) {
      failures++;
      log.error({ err, uploadId: u.id }, 'Failed to fail a stuck upload');
    }
  }

  // 2. Purge: never completed (24h) and failed (7d).
  const targets = [
    { label: 'orphaned', query: supabaseAdmin().from('uploads').select('id, storage_path').eq('status', 'uploaded').lt('created_at', iso(ORPHAN_TTL_HOURS * HOUR)) },
    { label: 'failed', query: supabaseAdmin().from('uploads').select('id, storage_path').eq('status', 'failed').lt('updated_at', iso(FAILED_TTL_DAYS * 24 * HOUR)) },
  ];
  for (const { label, query } of targets) {
    const { data: rows, error } = await query;
    if (error) {
      failures++;
      log.error({ err: error, label }, 'Failed to list uploads to purge');
      continue;
    }
    for (const row of rows ?? []) {
      try {
        const { error: removeError } = await supabaseAdmin().storage.from(STORAGE_BUCKET).remove([row.storage_path]);
        if (removeError) throw new Error(`storage remove: ${removeError.message}`);
        const { error: deleteError } = await supabaseAdmin().from('uploads').delete().eq('id', row.id);
        if (deleteError) throw new Error(`row delete: ${deleteError.message}`);
        purged++;
      } catch (err) {
        failures++;
        log.error({ err, uploadId: row.id, label }, 'Failed to purge upload');
      }
    }
  }

  if (purged) log.info({ count: purged }, 'Purged uploads');
  if (failures) throw new Error(`purge: ${failures} upload(s) could not be cleaned up`);
}
