import { Job } from 'bullmq';
import { supabaseAdmin } from '../../config/supabase';
import { STORAGE_BUCKET } from '../../modules/files/upload.service';
import { notify } from '../../modules/notifications/notifications.service';
import { createLogger } from '../../config/logger';

const log = createLogger('export-user-data-worker');

export const EXPORT_PREFIX = 'exports';
export const EXPORT_LINK_TTL_SECONDS = 60 * 60 * 24 * 7;
const PAGE_SIZE = 1000;
const IN_CHUNK = 100;

type Row = Record<string, unknown>;
// Builder from `select('*')` on one table; the caller adds its own scoping filter.
type Scope = (q: any) => any;

/**
 * AUDIT FIX (AW-10): every query result is checked and a failure aborts the whole export, so an export
 * can never claim to be complete while a section is silently empty. Rows are read with keyset
 * pagination on the primary key (PostgREST caps a response at 1000 rows), and id lists are queried in
 * chunks so no request URL grows without bound.
 */
async function fetchAll(table: string, scope: Scope): Promise<Row[]> {
  const out: Row[] = [];
  let after: string | null = null;
  for (;;) {
    let q = scope(supabaseAdmin().from(table).select('*')).order('id', { ascending: true }).limit(PAGE_SIZE);
    if (after) q = q.gt('id', after);
    const { data, error } = await q;
    if (error) throw new Error(`export: reading ${table} failed: ${(error as { message?: string }).message ?? 'unknown error'}`);
    const rows = (data ?? []) as Row[];
    out.push(...rows);
    if (rows.length < PAGE_SIZE) return out;
    after = String(rows[rows.length - 1].id);
  }
}

async function fetchAllIn(table: string, column: string, ids: string[]): Promise<Row[]> {
  const out: Row[] = [];
  for (let i = 0; i < ids.length; i += IN_CHUNK) {
    const chunk = ids.slice(i, i + IN_CHUNK);
    out.push(...(await fetchAll(table, (q) => q.in(column, chunk))));
  }
  return out;
}

export async function exportUserDataHandler(job: Job<{ userId: string }>): Promise<void> {
  const { userId } = job.data;

  // FIX (backend-takeover audit, Task #14 — GDPR export completeness):
  // The export previously only pulled `users`, `practice_sessions`,
  // `personas`, and `playbooks` via a top-level `.select('*')` each. On
  // Supabase/PostgREST, `.select('*')` never auto-joins related tables, so
  // every child table that stores the actual content of a session, persona,
  // or playbook — rather than just its header row — was silently omitted
  // from a "download all my data" export. Verified directly against
  // Postgres: `practice_sessions` rows exist with zero columns overlapping
  // `session_messages`, so a user's own sales-call transcript, AI debrief
  // feedback, skill scores, stated goals, and conversational state history
  // were never included despite living entirely under their own user_id
  // (transitively, via session_id -> practice_sessions.user_id).
  //
  // Also added: practice_profiles, curriculum_plans, badges,
  // user_skill_trend, notification_preferences, push_tokens, uploads (all
  // directly user_id-scoped), persona_sources (via persona_id ->
  // personas.created_by_user_id), and playbook_versions (via playbook_id ->
  // playbooks.created_by_user_id) — i.e. the actual playbook script content,
  // not just its title/metadata row.
  //
  // Deliberately still excluded: workspace-level tables (subscriptions,
  // payment_transactions, workspace_members, workspace_invites) and
  // system/internal tables (plans, system_config, webhook_events,
  // audit_log, analytics_events, ai_usage_log, ai_scoring_evaluations). The
  // workspace-level ones involve other workspace members' data and aren't
  // this user's personal data to begin with; a correct "my billing
  // history" export would need workspace-scoped access control this
  // single-user-keyed export doesn't have, so it's left out rather than
  // leaking teammates' payment data.
  const { data: profile, error: profileError } = await supabaseAdmin()
    .from('users')
    .select('id, email, display_name, created_at')
    .eq('id', userId)
    .single();
  if (profileError || !profile) throw new Error(`export: user ${userId} not found: ${profileError?.message ?? 'no row'}`);

  const byUser: Scope = (q) => q.eq('user_id', userId);
  const sessions = await fetchAll('practice_sessions', byUser);
  const personas = await fetchAll('personas', (q) => q.eq('created_by_user_id', userId));
  const playbooks = await fetchAll('playbooks', (q) => q.eq('created_by_user_id', userId));

  const sessionIds = sessions.map((r) => String(r.id));
  const personaIds = personas.map((r) => String(r.id));
  const playbookIds = playbooks.map((r) => String(r.id));

  const { data: notificationPreferences, error: prefsError } = await supabaseAdmin()
    .from('notification_preferences')
    .select('*')
    .eq('user_id', userId)
    .maybeSingle();
  if (prefsError) throw new Error(`export: reading notification_preferences failed: ${prefsError.message}`);

  const exportPayload: Record<string, unknown> = {
    profile,
    practice_profiles: await fetchAll('practice_profiles', byUser),
    sessions,
    session_messages: await fetchAllIn('session_messages', 'session_id', sessionIds),
    session_debriefs: await fetchAllIn('session_debriefs', 'session_id', sessionIds),
    session_skill_scores: await fetchAllIn('session_skill_scores', 'session_id', sessionIds),
    session_goals: await fetchAllIn('session_goals', 'session_id', sessionIds),
    session_context_summaries: await fetchAllIn('session_context_summaries', 'session_id', sessionIds),
    session_state_snapshots: await fetchAllIn('session_state_snapshots', 'session_id', sessionIds),
    session_retries: await fetchAllIn('session_retries', 'original_session_id', sessionIds),
    personas,
    persona_sources: await fetchAllIn('persona_sources', 'persona_id', personaIds),
    playbooks,
    playbook_versions: await fetchAllIn('playbook_versions', 'playbook_id', playbookIds),
    curriculum_plans: await fetchAll('curriculum_plans', byUser),
    badges: await fetchAll('badges', byUser),
    user_skill_trend: await fetchAll('user_skill_trend', byUser),
    notification_preferences: notificationPreferences ?? null,
    // The push token itself is a device credential, not the user's content; the export lists the
    // registrations without it. (The old select named a `platform` column that does not exist.)
    push_tokens: await fetchPushTokens(userId),
    uploads: await fetchAll('uploads', byUser),
    exported_at: new Date().toISOString(),
  };
  const exportPath = `${EXPORT_PREFIX}/${userId}-${Date.now()}.json`;

  const { error } = await supabaseAdmin()
    .storage.from(STORAGE_BUCKET)
    .upload(exportPath, JSON.stringify(exportPayload, null, 2), { contentType: 'application/json' });
  if (error) {
    log.error({ error, userId }, 'Failed to write data export');
    throw new Error(`export: storage upload failed: ${error.message}`);
  }

  const { data: signed, error: signError } = await supabaseAdmin()
    .storage.from(STORAGE_BUCKET)
    .createSignedUrl(exportPath, EXPORT_LINK_TTL_SECONDS);
  if (signError || !signed?.signedUrl) {
    throw new Error(`export: could not create a download link: ${signError?.message ?? 'no url'}`);
  }

  await notify({
    userId,
    channel: 'email',
    type: 'data_export_ready',
    title: 'Your DryRun data export is ready',
    body: 'Your requested data export is ready to download.',
    dedupeKey: `data_export_ready:${job.id ?? userId}`,
    emailHtml: `<p>Your data export is ready: <a href="${signed.signedUrl}">Download your data</a></p><p>This link expires in 7 days.</p>`,
  });
}

async function fetchPushTokens(userId: string): Promise<Row[]> {
  return fetchAll('push_tokens', (q) => q.eq('user_id', userId)).then((rows) =>
    rows.map(({ id, created_at, updated_at }) => ({ id, created_at, updated_at }))
  );
}
