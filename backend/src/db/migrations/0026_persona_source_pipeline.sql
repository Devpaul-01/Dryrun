-- PF-03: a scanner outage is not "virus found"; give it its own terminal state.
alter type av_scan_status add value if not exists 'scan_error';

-- PF-04: a failed generation says why, so the client can show it and offer a retry.
alter table personas add column if not exists generation_error text;

-- PF-05 / PF-07: creating a persona from a source is one transaction (persona + source), validates that
-- the upload belongs to the caller's workspace AND user and is for this purpose, and is idempotent per
-- upload (a double tap or retry returns the persona already created for that upload).
create or replace function create_persona_from_source(
  p_workspace_id uuid,
  p_user_id uuid,
  p_scenario_type text,
  p_source_kind persona_source_kind,
  p_pasted_text text,
  p_url text,
  p_upload_id uuid
) returns jsonb
language plpgsql
as $$
declare
  v_upload uploads%rowtype;
  v_persona_id uuid;
  v_source_id uuid;
  v_existing record;
begin
  if p_source_kind = 'upload' then
    if p_upload_id is null then
      raise exception 'UPLOAD_REQUIRED';
    end if;
    perform pg_advisory_xact_lock(hashtext('persona-upload:' || p_upload_id::text));

    select * into v_upload from uploads
     where id = p_upload_id and workspace_id = p_workspace_id and user_id = p_user_id and purpose = 'persona_source';
    if not found then
      raise exception 'UPLOAD_NOT_FOUND';
    end if;
    if v_upload.av_scan_status in ('flagged', 'scan_error') or v_upload.status = 'failed' then
      raise exception 'UPLOAD_REJECTED';
    end if;

    select ps.id as source_id, ps.persona_id into v_existing
      from persona_sources ps join personas p on p.id = ps.persona_id
     where ps.source_kind = 'upload' and ps.raw_reference = p_upload_id::text
       and p.workspace_id = p_workspace_id and p.deleted_at is null
     order by ps.created_at limit 1;
    if found then
      return jsonb_build_object('persona_id', v_existing.persona_id, 'source_id', v_existing.source_id,
                                'created', false, 'av_scan_status', v_upload.av_scan_status);
    end if;
  elsif p_source_kind = 'url' and p_url is null then
    raise exception 'URL_REQUIRED';
  elsif p_source_kind = 'pasted_text' and (p_pasted_text is null or length(trim(p_pasted_text)) = 0) then
    raise exception 'TEXT_REQUIRED';
  end if;

  insert into personas (workspace_id, created_by_user_id, name, role, main_pain, skepticism_about,
                        source_type, reusable, generation_status)
  values (p_workspace_id, p_user_id, 'Generating…', 'Generating…', '', '',
          case p_source_kind when 'pasted_text' then 'combined' when 'url' then 'company_url' else 'document' end::persona_source_type,
          true, 'generating')
  returning id into v_persona_id;

  insert into persona_sources (persona_id, source_kind, raw_reference, extracted_text, status, scenario_type)
  values (v_persona_id, p_source_kind,
          coalesce(p_pasted_text, p_url, p_upload_id::text, ''),
          case when p_source_kind = 'pasted_text' then p_pasted_text end,
          case when p_source_kind = 'pasted_text' then 'extracted' else 'pending' end::persona_source_status,
          p_scenario_type)
  returning id into v_source_id;

  return jsonb_build_object('persona_id', v_persona_id, 'source_id', v_source_id, 'created', true,
                            'av_scan_status', case when p_source_kind = 'upload' then v_upload.av_scan_status end);
end;
$$;

-- PF-09: lets the purge job tell "just failed" from "failed a week ago" and "stuck in processing".
alter table uploads add column if not exists updated_at timestamptz not null default now();
drop trigger if exists uploads_set_updated_at on uploads;
create trigger uploads_set_updated_at before update on uploads
  for each row execute function set_updated_at();
