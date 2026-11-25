import { supabaseAdmin } from '../../config/supabase';
import { ApiError } from '../../lib/apiError';
import { generatePlaybookContent } from '../ai/ai.service';
import { randomBytes } from 'crypto';
import { buildSessionTranscript } from './transcript';

type PlaybookContent = Awaited<ReturnType<typeof generatePlaybookContent>>;

interface PlaybookSource {
  sessionId: string | null;
  personaId: string | null;
  personaSnapshot: Record<string, unknown>;
  transcript: string;
}

/**
 * AUDIT FIX (PF-11): resolves the grounding for a playbook — always scoped to
 * the caller's workspace (and, for conversations, to the caller's own
 * sessions). The previous version fetched personas/sessions/transcripts by
 * bare id (cross-tenant read) and, because the route spread snake_case body
 * fields into a camelCase input, ignored the requested session entirely.
 */
async function resolveSource(input: {
  workspaceId: string;
  userId: string;
  personaId?: string | null;
  sessionId?: string | null;
}): Promise<PlaybookSource> {
  if (input.sessionId) {
    const { data: session } = await supabaseAdmin()
      .from('practice_sessions')
      .select('id, persona_id, persona_snapshot, status')
      .eq('id', input.sessionId)
      .eq('workspace_id', input.workspaceId)
      .eq('user_id', input.userId)
      .maybeSingle();
    if (!session) throw ApiError.notFound('Session not found.');
    if (session.status !== 'completed') {
      throw ApiError.badRequest('Finish the session before creating a playbook from it.');
    }
    const transcript = await buildSessionTranscript(session.id);
    if (!transcript) throw ApiError.badRequest('This session has no conversation to build a playbook from.');
    return {
      sessionId: session.id,
      personaId: session.persona_id ?? null,
      personaSnapshot: (session.persona_snapshot as Record<string, unknown>) ?? {},
      transcript,
    };
  }

  if (!input.personaId) {
    throw ApiError.badRequest('Provide a session_id or persona_id to build the playbook from.');
  }

  const { data: persona } = await supabaseAdmin()
    .from('personas')
    .select('*')
    .eq('id', input.personaId)
    .eq('workspace_id', input.workspaceId)
    .is('deleted_at', null)
    .maybeSingle();
  if (!persona) throw ApiError.notFound('Persona not found.');

  // Highest-scoring completed session of the caller's against this persona.
  const { data: best, error } = await supabaseAdmin()
    .from('session_skill_scores')
    .select('session_id, composite_score, practice_sessions!inner(persona_id, workspace_id, user_id)')
    .eq('practice_sessions.persona_id', input.personaId)
    .eq('practice_sessions.workspace_id', input.workspaceId)
    .eq('practice_sessions.user_id', input.userId)
    .order('composite_score', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw ApiError.internal('Failed to look up a session for this persona.');
  if (!best) throw ApiError.badRequest('No completed session found to generate a playbook from.');

  const transcript = await buildSessionTranscript(best.session_id);
  return { sessionId: best.session_id, personaId: persona.id, personaSnapshot: persona, transcript };
}

export async function generatePlaybook(input: {
  workspaceId: string;
  userId: string;
  personaId?: string;
  sessionId?: string;
  title?: string;
}) {
  const source = await resolveSource(input);
  const content = await generatePlaybookContent(input.workspaceId, {
    personaSnapshot: source.personaSnapshot,
    bestTranscript: source.transcript,
  });

  const { data: playbookId, error } = await supabaseAdmin().rpc('create_playbook_with_version', {
    p_workspace_id: input.workspaceId,
    p_user_id: input.userId,
    p_title: input.title ?? `Playbook — ${(source.personaSnapshot.name as string | undefined) ?? 'Persona'}`,
    p_source_session_id: source.sessionId,
    p_persona_id: source.personaId,
    p_content: content,
  });
  if (error || !playbookId) throw ApiError.internal('Failed to create playbook.');

  return getPlaybookById(playbookId as string, input.workspaceId);
}

export async function regeneratePlaybook(playbookId: string, workspaceId: string) {
  const { data: playbook } = await supabaseAdmin()
    .from('playbooks')
    .select('id, current_version_id, source_session_id, persona_id')
    .eq('id', playbookId)
    .eq('workspace_id', workspaceId)
    .maybeSingle();
  if (!playbook) throw ApiError.notFound('Playbook not found.');

  // AUDIT FIX (PF-12): re-ground on the original conversation when we know
  // it (playbooks created after migration 0019). Older playbooks only have
  // their previous version to work from.
  let personaSnapshot: Record<string, unknown> = {};
  let transcript = '';
  if (playbook.source_session_id) {
    const { data: session } = await supabaseAdmin()
      .from('practice_sessions')
      .select('persona_snapshot')
      .eq('id', playbook.source_session_id)
      .eq('workspace_id', workspaceId)
      .maybeSingle();
    personaSnapshot = (session?.persona_snapshot as Record<string, unknown>) ?? {};
    transcript = await buildSessionTranscript(playbook.source_session_id);
  }

  if (!transcript && playbook.current_version_id) {
    const { data: existing } = await supabaseAdmin()
      .from('playbook_versions')
      .select('opening_message, key_insight')
      .eq('id', playbook.current_version_id)
      .maybeSingle();
    if (existing) transcript = `${existing.opening_message}\n${existing.key_insight}`;
  }
  if (!transcript) throw ApiError.badRequest('This playbook has nothing to regenerate from.');

  const content = await generatePlaybookContent(workspaceId, { personaSnapshot, bestTranscript: transcript });

  const { error } = await supabaseAdmin().rpc('add_playbook_version', {
    p_playbook_id: playbookId,
    p_workspace_id: workspaceId,
    p_content: content,
  });
  if (error) throw ApiError.internal('Failed to save the regenerated playbook.');
  return getPlaybookById(playbookId, workspaceId);
}

export async function getPlaybookById(playbookId: string, workspaceId: string) {
  const { data: playbook } = await supabaseAdmin()
    .from('playbooks')
    .select('*, playbook_versions!playbooks_current_version_id_fkey(*)')
    .eq('id', playbookId)
    .eq('workspace_id', workspaceId)
    .single();
  if (!playbook) throw ApiError.notFound('Playbook not found.');
  return playbook;
}

export async function listPlaybookVersions(playbookId: string, workspaceId: string) {
  await getPlaybookById(playbookId, workspaceId);
  const { data } = await supabaseAdmin()
    .from('playbook_versions')
    .select('*')
    .eq('playbook_id', playbookId)
    .order('version_number', { ascending: false });
  return data ?? [];
}

export async function sharePlaybook(playbookId: string, workspaceId: string, attributionEnabled: boolean) {
  // AUDIT FIX (PF-13): re-sharing keeps the existing link stable instead of
  // silently rotating it, and a playbook that doesn't exist is a 404 rather
  // than a "token" for a page that can never load.
  const { data: existing } = await supabaseAdmin()
    .from('playbooks')
    .select('id, share_token')
    .eq('id', playbookId)
    .eq('workspace_id', workspaceId)
    .maybeSingle();
  if (!existing) throw ApiError.notFound('Playbook not found.');

  const token = existing.share_token ?? randomBytes(16).toString('base64url');
  const { error } = await supabaseAdmin()
    .from('playbooks')
    .update({ share_token: token, share_attribution_enabled: attributionEnabled })
    .eq('id', playbookId)
    .eq('workspace_id', workspaceId);
  if (error) throw ApiError.internal('Failed to share playbook.');
  return { share_token: token };
}

export async function revokeShare(playbookId: string, workspaceId: string) {
  const { data, error } = await supabaseAdmin()
    .from('playbooks')
    .update({ share_token: null })
    .eq('id', playbookId)
    .eq('workspace_id', workspaceId)
    .select('id');
  if (error) throw ApiError.internal('Failed to revoke share link.');
  if (!data?.length) throw ApiError.notFound('Playbook not found.');
}

const PUBLIC_VERSION_COLUMNS =
  'id, version_number, opening_message, discovery_questions, objection_responses, closing_cta, key_insight, created_at';

export async function getPublicPlaybook(token: string) {
  const { data } = await supabaseAdmin()
    .from('playbooks')
    .select(`title, share_attribution_enabled, playbook_versions!playbooks_current_version_id_fkey(${PUBLIC_VERSION_COLUMNS})`)
    .eq('share_token', token)
    .maybeSingle();
  if (!data) throw ApiError.notFound('This playbook link is invalid or has been revoked.');
  return data;
}
