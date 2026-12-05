import { supabaseAdmin } from '../../config/supabase';
import { ApiError } from '../../lib/apiError';
import { enqueueExtraction, enqueueSynthesis, failPersonaSource } from '../files/ingestion';
import { trackEvent } from '../analytics/analytics.service';

// FIX (BACKEND_API_RECOMMENDATIONS.md finding B3): listPersonas() used to
// live here as a plain, capped-at-100 query with no pagination beyond
// that cap — a workspace crossing 100 reusable personas would see the
// list silently truncate with no next_cursor, no total count, no signal
// anything was cut off. Moved to persona.routes.ts's GET /personas
// directly, matching this codebase's established convention (cursor
// pagination lives at the ROUTE layer — session.routes.ts, notifications.
// routes.ts, playbook.routes.ts, billing.routes.ts's GET /invoices all
// call fetchCursorPage from their route handler, not from a service
// function). Same deliberate breaking-change treatment already applied to
// GET /playbooks and GET /billing/invoices: response shape changes from
// `{ personas: [...] }` to `{ items: [...], next_cursor }`.

export async function createManualPersona(
  workspaceId: string,
  userId: string,
  input: {
    name: string;
    role: string;
    company_context?: string;
    main_pain: string;
    skepticism_about: string;
    communication_style?: string;
  }
) {
  const { data, error } = await supabaseAdmin()
    .from('personas')
    .insert({
      workspace_id: workspaceId,
      created_by_user_id: userId,
      name: input.name,
      role: input.role,
      company_context: input.company_context ?? null,
      main_pain: input.main_pain,
      skepticism_about: input.skepticism_about,
      communication_style: input.communication_style ?? 'professional and direct',
      source_type: 'generated',
      reusable: true,
      // Explicit rather than relying on the column default (audit finding
      // L2) — this persona is created synchronously with real, complete
      // data, so it's genuinely ready immediately.
      generation_status: 'ready',
    })
    .select('*')
    .single();
  if (error || !data) throw ApiError.internal('Failed to create persona.');

  await trackEvent('persona_created', { userId, workspaceId }, { sourceType: 'manual' });
  return data;
}

/**
 * Kicks off the persona-from-source ingestion pipeline. Pasted text
 * synthesizes fast enough to feel synchronous; URL/upload sources are
 * queued and the client is notified via a Supabase Realtime channel
 * scoped to the returned persona ID (see realtime/channels.ts).
 *
 * AUDIT FIX (PF-05, PF-07, PF-02, PF-04): the persona and its source are created in ONE transaction by
 * create_persona_from_source, which also verifies the upload belongs to this workspace and user and is not
 * rejected, and returns the existing persona if this upload was already used (double tap / retry). If the
 * job cannot be queued, the persona is failed visibly instead of being left 'generating' forever.
 * An upload source only starts extracting once the antivirus scan is clean (ingestion.ts).
 */
export async function createPersonaFromSource(input: {
  workspaceId: string;
  userId: string;
  scenarioType: string;
  sourceKind: 'pasted_text' | 'url' | 'upload';
  pastedText?: string;
  url?: string;
  uploadId?: string;
}) {
  const { data, error } = await supabaseAdmin().rpc('create_persona_from_source', {
    p_workspace_id: input.workspaceId,
    p_user_id: input.userId,
    p_scenario_type: input.scenarioType,
    p_source_kind: input.sourceKind,
    p_pasted_text: input.pastedText ?? null,
    p_url: input.url ?? null,
    p_upload_id: input.uploadId ?? null,
  });
  if (error || !data) {
    const msg = String(error?.message ?? '');
    if (msg.includes('UPLOAD_NOT_FOUND')) throw ApiError.notFound('Upload not found.');
    if (msg.includes('UPLOAD_REJECTED')) throw ApiError.badRequest('That upload did not pass our security checks. Please upload a different file.');
    if (/UPLOAD_REQUIRED|URL_REQUIRED|TEXT_REQUIRED/.test(msg)) throw ApiError.badRequest('A source is required for the chosen source type.');
    throw ApiError.internal('Failed to create persona.');
  }
  const result = data as { persona_id: string; source_id: string; created: boolean };
  const ref = { personaId: result.persona_id, personaSourceId: result.source_id, workspaceId: input.workspaceId, scenarioType: input.scenarioType };

  try {
    if (input.sourceKind === 'pasted_text') {
      await enqueueSynthesis(ref);
    } else if (input.sourceKind === 'url') {
      await enqueueExtraction({ ...ref, sourceKind: 'url' });
    } else {
      // Re-read after the transaction committed: if the scan finished in between, its hand-off may have
      // run before this source existed, so this is the other half of the exactly-once start.
      const { data: upload } = await supabaseAdmin().from('uploads').select('av_scan_status').eq('id', input.uploadId!).eq('workspace_id', input.workspaceId).maybeSingle();
      if (upload?.av_scan_status === 'clean') await enqueueExtraction({ ...ref, sourceKind: 'upload' });
    }
  } catch (err) {
    if (result.created) {
      await failPersonaSource(result.source_id, result.persona_id, 'We could not start generating that persona. Please try again.');
    }
    throw err;
  }

  if (result.created) {
    await trackEvent('persona_created', { userId: input.userId, workspaceId: input.workspaceId }, { sourceType: input.sourceKind });
  }

  const { data: persona } = await supabaseAdmin()
    .from('personas')
    .select('id, name, role, generation_status, generation_error')
    .eq('id', result.persona_id)
    .eq('workspace_id', input.workspaceId)
    .single();
  return persona ?? { id: result.persona_id };
}

export async function getPersonaById(id: string, workspaceId: string) {
  const { data, error } = await supabaseAdmin()
    .from('personas')
    .select('*')
    .eq('id', id)
    .eq('workspace_id', workspaceId)
    .is('deleted_at', null)
    .single();
  if (error || !data) throw ApiError.notFound('Persona not found.');
  return data;
}

/**
 * FIX (audit finding H2): this used to have no soft-delete filter, meaning
 * PATCH /personas/:id on an already-deleted persona would succeed and
 * return the updated row — resurrecting/mutating data that should be
 * inert. Now matches getPersonaById's existing, correct filter.
 *
 * FIX (audit finding L2): also sets generation_status: 'ready' on every
 * successful update. A user manually completing a still-'generating' or
 * 'failed' placeholder's fields via this endpoint IS the resolution of
 * generation from the product's perspective — same reasoning as the
 * optimistic-concurrency fix on synthesizePersona.worker.ts's own final
 * write (the user's own edit wins). Harmless no-op for the common case of
 * editing an already-'ready' persona. Set AFTER spreading `updates` (not
 * merged alongside it) so this value always wins even if `updates` were
 * ever populated from a differently-validated call site in the future —
 * updatePersonaSchema has no generation_status field today, so this can't
 * currently be overridden by caller input, but this ordering keeps that
 * guarantee independent of the schema.
 */
export async function updatePersona(id: string, workspaceId: string, updates: Record<string, unknown>) {
  const { data, error } = await supabaseAdmin()
    .from('personas')
    .update({ ...updates })
    .eq('id', id)
    .eq('workspace_id', workspaceId)
    .is('deleted_at', null)
    .select('*')
    .single();
  if (error || !data) throw ApiError.notFound('Persona not found.');

  // AUDIT FIX (PF-07): an edit no longer marks the persona 'ready' unconditionally. A persona that is
  // still 'generating' or 'failed' becomes 'ready' only once the person has filled in every required
  // field (no placeholder left); otherwise it keeps its state and the in-flight job still owns it.
  if (data.generation_status !== 'ready' && isComplete(data)) {
    const { data: ready, error: readyError } = await supabaseAdmin()
      .from('personas')
      .update({ generation_status: 'ready', generation_error: null })
      .eq('id', id)
      .eq('workspace_id', workspaceId)
      .select('*')
      .single();
    if (readyError || !ready) throw ApiError.internal('Failed to update persona.');
    return ready;
  }
  return data;
}

const PLACEHOLDER = 'Generating…';
function isComplete(p: { name?: string; role?: string; main_pain?: string; skepticism_about?: string }): boolean {
  return [p.name, p.role, p.main_pain, p.skepticism_about].every((v) => typeof v === 'string' && v.trim() !== '' && v !== PLACEHOLDER);
}

/**
 * FIX (audit finding H2): the update's result was never checked, so
 * DELETE /personas/:id on a nonexistent or already-deleted ID silently
 * returned 200 { success: true } with no indication nothing happened —
 * inconsistent with this same codebase's own established convention
 * (workspace.service.ts's removeMember/updateMemberRole check exactly
 * this same class of unchecked write). Now verifies the update actually
 * matched an active (not-yet-deleted) row before treating it as success.
 */
export async function deletePersona(id: string, workspaceId: string) {
  const { data, error } = await supabaseAdmin()
    .from('personas')
    .update({ deleted_at: new Date().toISOString() })
    .eq('id', id)
    .eq('workspace_id', workspaceId)
    .is('deleted_at', null)
    .select('id')
    .maybeSingle();

  if (error || !data) {
    throw ApiError.notFound('Persona not found.');
  }
}
