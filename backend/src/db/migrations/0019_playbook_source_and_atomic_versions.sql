-- =============================================================================
-- 0019: playbook provenance + atomic creation/versioning
-- =============================================================================
-- Audit findings PF-11 / PF-12.
--
-- * playbooks now remember the session / persona they were generated from, so
--   "regenerate" can re-ground on the real conversation instead of feeding the
--   previous output back into the model (quality decay).
-- * create_playbook_with_version() creates the playbook row and its first
--   version in one transaction (previously two statements; a failure between
--   them left a playbook with current_version_id = null that crashed
--   regenerate).
-- * add_playbook_version() allocates the next version number under a row lock
--   (previously count()+1, racy under concurrent regenerations).
-- =============================================================================

alter table playbooks
  add column if not exists source_session_id uuid references practice_sessions(id) on delete set null,
  add column if not exists persona_id uuid references personas(id) on delete set null;

create or replace function create_playbook_with_version(
  p_workspace_id uuid,
  p_user_id uuid,
  p_title text,
  p_source_session_id uuid,
  p_persona_id uuid,
  p_content jsonb
)
returns uuid
language plpgsql
as $$
declare
  v_playbook_id uuid;
  v_version_id uuid;
begin
  insert into playbooks (workspace_id, created_by_user_id, title, source_session_id, persona_id)
  values (p_workspace_id, p_user_id, p_title, p_source_session_id, p_persona_id)
  returning id into v_playbook_id;

  insert into playbook_versions (
    playbook_id, version_number, opening_message, discovery_questions,
    objection_responses, closing_cta, key_insight
  ) values (
    v_playbook_id, 1,
    p_content->>'opening_message',
    coalesce(p_content->'discovery_questions', '[]'::jsonb),
    coalesce(p_content->'objection_responses', '[]'::jsonb),
    p_content->>'closing_cta',
    p_content->>'key_insight'
  )
  returning id into v_version_id;

  update playbooks set current_version_id = v_version_id, updated_at = now() where id = v_playbook_id;
  return v_playbook_id;
end;
$$;

create or replace function add_playbook_version(
  p_playbook_id uuid,
  p_workspace_id uuid,
  p_content jsonb
)
returns uuid
language plpgsql
as $$
declare
  v_locked uuid;
  v_next integer;
  v_version_id uuid;
begin
  -- Serialise concurrent regenerations of the same playbook.
  select id into v_locked
  from playbooks
  where id = p_playbook_id and workspace_id = p_workspace_id
  for update;

  if v_locked is null then
    raise exception 'playbook % not found in workspace %', p_playbook_id, p_workspace_id
      using errcode = 'P0002';
  end if;

  select coalesce(max(version_number), 0) + 1 into v_next
  from playbook_versions where playbook_id = p_playbook_id;

  insert into playbook_versions (
    playbook_id, version_number, opening_message, discovery_questions,
    objection_responses, closing_cta, key_insight
  ) values (
    p_playbook_id, v_next,
    p_content->>'opening_message',
    coalesce(p_content->'discovery_questions', '[]'::jsonb),
    coalesce(p_content->'objection_responses', '[]'::jsonb),
    p_content->>'closing_cta',
    p_content->>'key_insight'
  )
  returning id into v_version_id;

  update playbooks set current_version_id = v_version_id, updated_at = now() where id = p_playbook_id;
  return v_version_id;
end;
$$;
