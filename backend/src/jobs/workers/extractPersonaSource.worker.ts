import { Job } from 'bullmq';
import { supabaseAdmin } from '../../config/supabase';
import { extractTextFromPdf, extractTextFromDocx, extractTextFromUrl, extractTextFromImage } from '../../modules/files/extraction.service';
import { STORAGE_BUCKET } from '../../modules/files/upload.service';
import { publishStatus } from '../../realtime/channels';
import { ApiError } from '../../lib/apiError';
import { ParseRejectedError } from '../../lib/sandboxedParse';
import { enqueueSynthesis, failPersonaSource, isFinalAttempt } from '../../modules/files/ingestion';
import { createLogger } from '../../config/logger';

const log = createLogger('extract-persona-source-worker');

const PII_PATTERN = /@[\w.-]+\.\w+|\b\d{3}[-.\s]?\d{3}[-.\s]?\d{4}\b/; // email or phone-like patterns

export async function extractPersonaSourceHandler(
  job: Job<{ personaId: string; personaSourceId: string; workspaceId: string; scenarioType?: string; sourceKind: string }>
): Promise<void> {
  const { personaId, personaSourceId, workspaceId, sourceKind } = job.data;

  const { data: source, error: sourceError } = await supabaseAdmin().from('persona_sources').select('*').eq('id', personaSourceId).maybeSingle();
  if (sourceError) throw new Error(`loading persona source failed: ${sourceError.message}`);
  if (!source) return;
  // The source must belong to the persona and workspace named in the job (defence in depth, PF-05).
  if (source.persona_id !== personaId) {
    log.error({ personaSourceId, personaId }, 'Extraction job does not match its source — ignoring');
    return;
  }

  // Idempotent re-run: already past extraction means only the hand-off to synthesis may be missing.
  const scenarioType = source.scenario_type ?? job.data.scenarioType ?? '';
  if (source.status === 'synthesized') return;
  if (source.status === 'extracted') {
    await enqueueSynthesis({ personaId, personaSourceId, workspaceId, scenarioType });
    return;
  }
  if (source.status === 'extraction_failed') return;

  try {
    let extractedText = '';
    let uploadId: string | null = null;

    if (sourceKind === 'url') {
      extractedText = await extractTextFromUrl(source.raw_reference);
    } else if (sourceKind === 'upload') {
      const { data: upload, error: uploadError } = await supabaseAdmin().from('uploads').select('*').eq('id', source.raw_reference).maybeSingle();
      if (uploadError) throw new Error(`loading upload failed: ${uploadError.message}`);
      if (!upload) throw ApiError.badRequest('Referenced upload not found');
      if (upload.workspace_id !== workspaceId) throw ApiError.badRequest('Referenced upload not found');

      // AUDIT FIX (PF-02): never parse a file the antivirus gate has not cleared. A pending upload is
      // simply not ready: the scan job hands off to extraction (exactly once) when it finishes.
      if (upload.av_scan_status === 'pending') {
        log.info({ personaSourceId, uploadId: upload.id }, 'Upload not scanned yet — extraction will be started by the scan hand-off');
        return;
      }
      if (upload.av_scan_status !== 'clean') {
        throw ApiError.badRequest('That file did not pass our security checks.');
      }

      uploadId = upload.id;
      const { data: fileData, error: downloadError } = await supabaseAdmin().storage.from(STORAGE_BUCKET).download(upload.storage_path);
      if (downloadError || !fileData) throw new Error(`Failed to download upload: ${downloadError?.message ?? 'no data'}`);
      const buffer = Buffer.from(await fileData.arrayBuffer());

      if (upload.mime_type === 'application/pdf') extractedText = await extractTextFromPdf(buffer);
      else if (upload.mime_type.includes('word')) extractedText = await extractTextFromDocx(buffer);
      else if (upload.mime_type.startsWith('image/')) extractedText = await extractTextFromImage(buffer, upload.mime_type);
      else extractedText = buffer.toString('utf8').slice(0, 20000);
    }

    const containsFlaggedPii = source.source_kind === 'pasted_text' ? false : PII_PATTERN.test(extractedText);

    const { error: saveError } = await supabaseAdmin()
      .from('persona_sources')
      .update({ extracted_text: extractedText, status: 'extracted', contains_flagged_pii: containsFlaggedPii })
      .eq('id', personaSourceId);
    if (saveError) throw new Error(`saving extracted text failed: ${saveError.message}`);

    if (uploadId) {
      const { error: doneError } = await supabaseAdmin().from('uploads').update({ status: 'processed' }).eq('id', uploadId);
      if (doneError) log.warn({ err: doneError, uploadId }, 'Could not mark upload processed');
    }

    await publishStatus('persona', personaId, 'extracted', { personaId });
    await enqueueSynthesis({ personaId, personaSourceId, workspaceId, scenarioType });
  } catch (err) {
    // A client error (blocked URL, rejected file) can never succeed on retry; anything else is retried
    // until the attempts run out. Either way the persona ends in a visible 'failed' state (PF-04).
    const terminal = err instanceof ApiError || err instanceof ParseRejectedError || isFinalAttempt(job);
    log.error({ err, personaSourceId, terminal }, 'Persona source extraction failed');
    if (!terminal) throw err;
    if (sourceKind === 'upload') {
      await supabaseAdmin().from('uploads').update({ status: 'failed' }).eq('id', source.raw_reference);
    }
    await failPersonaSource(
      personaSourceId,
      personaId,
      'We could not process that source. Try pasting the text directly instead.'
    );
  }
}
