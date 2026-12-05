import { Job } from 'bullmq';
import { supabaseAdmin } from '../../config/supabase';
import { scanBuffer } from '../../modules/files/avScan.service';
import { STORAGE_BUCKET, MAX_SIZE_BYTES } from '../../modules/files/upload.service';
import { matchesDeclaredType } from '../../modules/files/fileSignature';
import { failSourcesForUpload, isFinalAttempt, startExtractionForCleanUpload } from '../../modules/files/ingestion';
import { createLogger } from '../../config/logger';

const log = createLogger('av-scan-worker');

async function must<T extends { error: { message: string } | null }>(what: string, p: PromiseLike<T>): Promise<T> {
  const res = await p;
  if (res.error) throw new Error(`${what} failed: ${res.error.message}`);
  return res;
}

/**
 * AUDIT FIX (PF-02, PF-03, PF-06):
 *  - Only a real detection (or a file that is not what it claims to be) rejects an upload and deletes the object.
 *  - A scanner outage or a failed download throws, so BullMQ retries with backoff. If every attempt
 *    fails the upload is marked `scan_error` (the object is KEPT so the user can retry) and any persona
 *    waiting on it is failed instead of polling forever.
 *  - On a clean result the hand-off to extraction goes through the shared, exactly-once enqueue.
 *  - Re-running the job for an already-scanned upload is safe.
 */
export async function avScanUploadHandler(job: Job<{ uploadId: string; workspaceId: string }>): Promise<void> {
  const { uploadId, workspaceId } = job.data;

  const { data: upload, error: loadError } = await supabaseAdmin().from('uploads').select('*').eq('id', uploadId).maybeSingle();
  if (loadError) throw new Error(`loading upload failed: ${loadError.message}`);
  if (!upload) return;
  if (upload.workspace_id !== workspaceId) {
    log.error({ uploadId, workspaceId }, 'AV scan job workspace does not match the upload — ignoring');
    return;
  }

  if (upload.av_scan_status === 'flagged') return;
  if (upload.av_scan_status === 'clean') {
    // Retry of a job that already scanned: just make sure the hand-off happened.
    if (upload.purpose === 'persona_source') await startExtractionForCleanUpload(uploadId, workspaceId);
    return;
  }

  try {
    const { data: fileData, error } = await supabaseAdmin().storage.from(STORAGE_BUCKET).download(upload.storage_path);
    if (error || !fileData) throw new Error(`download failed: ${error?.message ?? 'no data'}`);
    const buffer = Buffer.from(await fileData.arrayBuffer());

    const reject = async (reason: string) => {
      await must('marking upload rejected', supabaseAdmin().from('uploads').update({ status: 'failed', av_scan_status: 'flagged' }).eq('id', uploadId));
      await must('removing rejected object', supabaseAdmin().storage.from(STORAGE_BUCKET).remove([upload.storage_path]));
      await failSourcesForUpload(uploadId, 'That file was rejected by our security checks. Try a different file or paste the text instead.');
      log.warn({ uploadId, reason }, 'Upload rejected — object deleted from storage');
    };

    if (buffer.length > MAX_SIZE_BYTES) return await reject('oversize');
    if (!matchesDeclaredType(buffer, upload.mime_type)) return await reject('content does not match declared type');

    const scan = await scanBuffer(buffer);
    if (!scan.clean) return await reject(scan.reason ?? 'flagged');
  } catch (err) {
    if (!isFinalAttempt(job)) throw err; // scanner outage, download hiccup, DB blip: retry with backoff
    // Out of retries: stop the user waiting forever, keep the object.
    log.error({ err, uploadId }, 'ALERT: AV scan could not complete after all retries');
    await must('marking scan error', supabaseAdmin().from('uploads').update({ status: 'failed', av_scan_status: 'scan_error' }).eq('id', uploadId));
    await failSourcesForUpload(uploadId, 'We could not scan that file right now. Please try uploading it again in a few minutes.');
    throw err;
  }

  await must('marking upload clean', supabaseAdmin().from('uploads').update({ av_scan_status: 'clean' }).eq('id', uploadId));

  if (upload.purpose === 'persona_source') {
    // The persona_sources row is created by POST /personas/from-source; start extraction if it already
    // exists. If it does not exist yet, that request starts extraction itself when it sees a clean upload.
    await startExtractionForCleanUpload(uploadId, workspaceId);
  } else {
    await must('marking upload processed', supabaseAdmin().from('uploads').update({ status: 'processed' }).eq('id', uploadId));
  }
}
