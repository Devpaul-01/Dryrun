import { randomUUID } from 'crypto';
import { supabaseAdmin } from '../../config/supabase';
import { ApiError } from '../../lib/apiError';
import { enqueue } from '../../jobs/queues';

// IMPORTANT: this only validates the client-DECLARED size_bytes field at
// signed-URL-issuance time, below — it cannot enforce the actual byte
// count of what gets uploaded, since the real upload goes straight from
// the client to Supabase Storage via the signed URL and never passes
// back through this backend. The real enforcement point is the
// dryrun-uploads bucket's own `file_size_limit` setting, which must be
// configured to match when the bucket is created (see
// src/db/migrations/README.md's Storage bucket section) — the installed
// @supabase/storage-js version's createSignedUploadUrl() has no
// size-limit parameter of its own to pass through from here.
const MAX_SIZE_BYTES = 10 * 1024 * 1024;
const ALLOWED_MIME_TYPES = new Set([
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/plain',
  'image/png',
  'image/jpeg',
]);
const STORAGE_BUCKET = 'dryrun-uploads';

/** Storage-safe name: no path separators, no traversal, only [A-Za-z0-9._-], bounded length, extension kept. */
export function safeFilename(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  const dot = base.lastIndexOf('.');
  const ext = dot > 0 ? base.slice(dot + 1).replace(/[^A-Za-z0-9]/g, '').slice(0, 10) : '';
  const stem = (dot > 0 ? base.slice(0, dot) : base).replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 80) || 'file';
  return ext ? `${stem}.${ext}` : stem;
}

/** Name shown back to the user: original text minus path parts and control characters. */
export function displayFilename(name: string): string {
  // eslint-disable-next-line no-control-regex
  const base = (name.split(/[\\/]/).pop() ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return (base || 'file').slice(0, 255);
}

export async function createSignedUploadUrl(input: {
  workspaceId: string;
  userId: string;
  purpose: 'persona_source' | 'session_context';
  filename: string;
  mimeType: string;
  sizeBytes: number;
}) {
  if (!ALLOWED_MIME_TYPES.has(input.mimeType)) {
    throw ApiError.badRequest('File type not supported. Allowed: PDF, DOCX, TXT, PNG, JPG.');
  }
  if (input.sizeBytes > MAX_SIZE_BYTES) {
    throw ApiError.badRequest(`File too large. Maximum size is ${MAX_SIZE_BYTES / 1024 / 1024}MB.`);
  }

  // AUDIT FIX (PF-06): the client-supplied name never reaches the storage path as-is.
  const storagePath = `${input.workspaceId}/${randomUUID()}-${safeFilename(input.filename)}`;

  const { data: uploadRow, error } = await supabaseAdmin()
    .from('uploads')
    .insert({
      workspace_id: input.workspaceId,
      user_id: input.userId,
      purpose: input.purpose,
      storage_path: storagePath,
      original_filename: displayFilename(input.filename),
      mime_type: input.mimeType,
      size_bytes: input.sizeBytes,
      status: 'uploaded',
      av_scan_status: 'pending',
    })
    .select('id')
    .single();
  if (error || !uploadRow) throw ApiError.internal('Failed to initialize upload.');

  const { data: signed, error: signError } = await supabaseAdmin()
    .storage.from(STORAGE_BUCKET)
    .createSignedUploadUrl(storagePath);
  if (signError || !signed) throw ApiError.internal('Failed to create signed upload URL.');

  return { upload_id: uploadRow.id, signed_url: signed.signedUrl, storage_path: storagePath };
}

/**
 * SECURITY FIX: completeUpload, getUpload, and deleteUpload below used to
 * be scoped by workspace_id only — any workspace member could complete,
 * view, or (most consequentially) permanently delete any other member's
 * uploaded file by ID. Unlike personas (deliberately reusable/shared
 * across a workspace, per personas.reusable), an upload is an individual
 * attachment a specific user is adding to their own persona-source or
 * session — session_message_attachments ties it to a session that is
 * itself user-owned (see session.service.ts's authorization fixes). All
 * three functions now also require userId to match uploads.user_id.
 */
export async function completeUpload(uploadId: string, workspaceId: string, userId: string) {
  const { data: upload, error } = await supabaseAdmin()
    .from('uploads')
    .select('*')
    .eq('id', uploadId)
    .eq('workspace_id', workspaceId)
    .eq('user_id', userId)
    .single();
  if (error || !upload) throw ApiError.notFound('Upload not found.');

  // AUDIT FIX (PF-06): complete is idempotent. Only the first call (status 'uploaded') starts a scan; a
  // repeat just reports where the upload is, instead of re-enqueueing and resetting its state.
  if (upload.status !== 'uploaded') return { upload_id: uploadId, status: upload.status };

  // The object must really be there, and no larger than allowed: the signed URL itself cannot cap size,
  // so the real size is read from storage rather than trusting the declared one.
  const slash = upload.storage_path.lastIndexOf('/');
  const dir = upload.storage_path.slice(0, slash);
  const name = upload.storage_path.slice(slash + 1);
  const { data: listing, error: listError } = await supabaseAdmin().storage.from(STORAGE_BUCKET).list(dir, { limit: 5, search: name });
  if (listError) throw ApiError.serviceUnavailable('Could not verify the upload right now. Please retry.');
  const object = (listing ?? []).find((o) => o.name === name);
  if (!object) throw ApiError.badRequest('The file has not finished uploading yet.');
  const actualSize = Number((object.metadata as { size?: number } | null)?.size ?? upload.size_bytes);
  if (actualSize > MAX_SIZE_BYTES) {
    await supabaseAdmin().storage.from(STORAGE_BUCKET).remove([upload.storage_path]);
    await supabaseAdmin().from('uploads').update({ status: 'failed', size_bytes: actualSize }).eq('id', uploadId).eq('workspace_id', workspaceId);
    throw ApiError.badRequest(`File too large. Maximum size is ${MAX_SIZE_BYTES / 1024 / 1024}MB.`);
  }

  // Atomic claim: of two concurrent completes, exactly one moves uploaded -> processing.
  const { data: claimed, error: claimError } = await supabaseAdmin()
    .from('uploads')
    .update({ status: 'processing', size_bytes: actualSize })
    .eq('id', uploadId)
    .eq('workspace_id', workspaceId)
    .eq('status', 'uploaded')
    .select('id')
    .maybeSingle();
  if (claimError) throw ApiError.internal('Failed to complete the upload.');
  if (!claimed) return { upload_id: uploadId, status: 'processing' };

  try {
    await enqueue('persona-ingestion', 'av_scan_upload', { uploadId, workspaceId }, { idempotencyKey: `av-scan-${uploadId}` });
  } catch (err) {
    // Not queued: release the claim so the client's retry of /complete can start the scan.
    await supabaseAdmin().from('uploads').update({ status: 'uploaded' }).eq('id', uploadId).eq('workspace_id', workspaceId).eq('status', 'processing');
    throw err;
  }

  return { upload_id: uploadId, status: 'processing' };
}

export async function getUpload(uploadId: string, workspaceId: string, userId: string) {
  const { data, error } = await supabaseAdmin()
    .from('uploads')
    .select('id, status, av_scan_status, original_filename, purpose')
    .eq('id', uploadId)
    .eq('workspace_id', workspaceId)
    .eq('user_id', userId)
    .single();
  if (error || !data) throw ApiError.notFound('Upload not found.');
  return data;
}

export async function deleteUpload(uploadId: string, workspaceId: string, userId: string) {
  const { data: upload } = await supabaseAdmin()
    .from('uploads')
    .select('storage_path')
    .eq('id', uploadId)
    .eq('workspace_id', workspaceId)
    .eq('user_id', userId)
    .maybeSingle();

  if (!upload) throw ApiError.notFound('Upload not found.');

  await supabaseAdmin().storage.from(STORAGE_BUCKET).remove([upload.storage_path]);
  await supabaseAdmin().from('uploads').delete().eq('id', uploadId).eq('workspace_id', workspaceId).eq('user_id', userId);
}

export { STORAGE_BUCKET, MAX_SIZE_BYTES, ALLOWED_MIME_TYPES };
