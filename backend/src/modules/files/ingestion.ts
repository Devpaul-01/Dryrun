import type { Job } from 'bullmq';
import { supabaseAdmin } from '../../config/supabase';
import { enqueue } from '../../jobs/queues';
import { publishStatus } from '../../realtime/channels';
import { createLogger } from '../../config/logger';

const log = createLogger('persona-ingestion');

/** True when BullMQ will not retry this job again after the current attempt fails. */
export function isFinalAttempt(job: Pick<Job, 'attemptsMade' | 'opts'>): boolean {
  return (job.attemptsMade ?? 0) + 1 >= (job.opts?.attempts ?? 1);
}

interface ExtractionRef {
  personaId: string;
  personaSourceId: string;
  workspaceId: string;
  scenarioType?: string | null;
  sourceKind: 'url' | 'upload';
}

/**
 * AUDIT FIX (PF-02): the one place extraction is started. The key is derived from the source, so the
 * "scan finished" hand-off and the "source created" path can both call it and exactly one job exists.
 * `attempt` lets an explicit user retry start a fresh job for the same source.
 */
export async function enqueueExtraction(ref: ExtractionRef, attempt?: number): Promise<void> {
  await enqueue(
    'persona-ingestion',
    'extract_persona_source',
    {
      personaId: ref.personaId,
      personaSourceId: ref.personaSourceId,
      workspaceId: ref.workspaceId,
      scenarioType: ref.scenarioType ?? undefined,
      sourceKind: ref.sourceKind,
    },
    { idempotencyKey: `extract-${ref.personaSourceId}${attempt ? `-r${attempt}` : ''}` }
  );
}

export async function enqueueSynthesis(
  ref: { personaId: string; personaSourceId: string; workspaceId: string; scenarioType?: string | null },
  attempt?: number
): Promise<void> {
  await enqueue(
    'persona-ingestion',
    'synthesize_persona',
    {
      personaId: ref.personaId,
      personaSourceId: ref.personaSourceId,
      workspaceId: ref.workspaceId,
      scenarioType: ref.scenarioType ?? undefined,
    },
    { idempotencyKey: `synthesize-${ref.personaSourceId}${attempt ? `-r${attempt}` : ''}` }
  );
}

/**
 * AUDIT FIX (PF-04): a terminal ingestion failure always lands on the persona too — generation_status
 * 'failed' plus a user-facing reason — so a client polling the persona stops waiting and can offer a
 * retry. Only a persona that is still 'generating' is touched: a persona the user has since completed by
 * hand must not be flipped back to failed.
 */
export async function failPersonaSource(
  personaSourceId: string,
  personaId: string,
  message: string
): Promise<void> {
  const { error: srcError } = await supabaseAdmin()
    .from('persona_sources')
    .update({ status: 'extraction_failed' })
    .eq('id', personaSourceId);
  if (srcError) log.error({ err: srcError, personaSourceId }, 'Failed to mark persona source failed');

  const { error: personaError } = await supabaseAdmin()
    .from('personas')
    .update({ generation_status: 'failed', generation_error: message })
    .eq('id', personaId)
    .eq('generation_status', 'generating');
  if (personaError) log.error({ err: personaError, personaId }, 'Failed to mark persona generation failed');

  await publishStatus('persona', personaId, 'extraction_failed', { personaId, message });
}

/** Called when an upload reaches a terminal bad state: fail every persona source that points at it. */
export async function failSourcesForUpload(uploadId: string, message: string): Promise<void> {
  const { data: sources, error } = await supabaseAdmin()
    .from('persona_sources')
    .select('id, persona_id')
    .eq('source_kind', 'upload')
    .eq('raw_reference', uploadId);
  if (error) throw new Error(`could not look up persona sources for upload ${uploadId}: ${error.message}`);
  for (const s of sources ?? []) await failPersonaSource(s.id, s.persona_id, message);
}

/** Hand-off from "scan clean": start extraction for the source that references this upload, if one exists yet. */
export async function startExtractionForCleanUpload(uploadId: string, workspaceId: string): Promise<void> {
  const { data: sources, error } = await supabaseAdmin()
    .from('persona_sources')
    .select('id, persona_id, scenario_type, status')
    .eq('source_kind', 'upload')
    .eq('raw_reference', uploadId);
  if (error) throw new Error(`could not look up persona sources for upload ${uploadId}: ${error.message}`);
  for (const s of sources ?? []) {
    if (s.status !== 'pending') continue;
    await enqueueExtraction({
      personaId: s.persona_id,
      personaSourceId: s.id,
      workspaceId,
      scenarioType: s.scenario_type,
      sourceKind: 'upload',
    });
  }
}
