-- =============================================================================
-- 0022: atomic session turn, atomic session creation, monotonic summaries
-- =============================================================================
-- Audit findings PS-03, PS-04, PS-06, PS-08, PS-11, PS-14.
--
--  record_session_turn()   persists the user message, buyer reply, state snapshot,
--                         attachments and evaluation delta in ONE transaction, after
--                         the AI reply has been generated. It locks the session row,
--                         refuses ended sessions, and refuses to apply a turn that was
--                         computed against a stale transcript (optimistic check on
--                         next_sequence_index), which gives DB-level protection even if
--                         the Redis turn lock is lost.
--  create_active_session() inserts the session as `active` together with its baseline
--                         snapshot and goal, so a failure can never leave an orphan
--                         `pending` row that counts against the user's quota.
--  upsert_context_summary() only ever moves a session's summary forward.
-- =============================================================================

alter table session_messages add column if not exists client_message_id text;

create unique index if not exists session_messages_client_message_id_key
  on session_messages (session_id, client_message_id)
  where client_message_id is not null;

create or replace function record_session_turn(
  p_session_id uuid,
  p_user_id uuid,
  p_expected_next_seq integer,
  p_user_message_id uuid,
  p_user_content text,
  p_client_message_id text,
  p_buyer_content text,
  p_internal_monologue text,
  p_monologue_severity text,
  p_interest numeric,
  p_trust numeric,
  p_confusion numeric,
  p_buying_intent numeric,
  p_objection_likelihood numeric,
  p_momentum numeric,
  p_prompt_version text,
  p_attachment_upload_ids uuid[],
  p_evaluation_id uuid,
  p_accepted_delta jsonb
) returns table (user_message_id uuid, buyer_message_id uuid, buyer_seq integer)
language plpgsql
as $$
declare
  v_session practice_sessions%rowtype;
  v_user_seq integer;
  v_buyer_seq integer;
  v_buyer_id uuid;
begin
  select * into v_session
    from practice_sessions
   where id = p_session_id and user_id = p_user_id
   for update;
  if not found then
    raise exception 'SESSION_NOT_FOUND';
  end if;
  if v_session.status <> 'active' then
    raise exception 'SESSION_NOT_ACTIVE';
  end if;
  if v_session.next_sequence_index <> p_expected_next_seq then
    raise exception 'TURN_CONFLICT';
  end if;

  v_user_seq := v_session.next_sequence_index;
  v_buyer_seq := v_user_seq + 1;

  update practice_sessions
     set next_sequence_index = v_user_seq + 2, updated_at = now()
   where id = p_session_id;

  insert into session_messages (id, session_id, role, content, sequence_index, client_message_id)
  values (p_user_message_id, p_session_id, 'user', p_user_content, v_user_seq, p_client_message_id);

  insert into session_messages (session_id, role, content, internal_monologue,
                                monologue_severity, sequence_index)
  values (p_session_id, 'buyer', p_buyer_content, p_internal_monologue,
          p_monologue_severity::monologue_severity, v_buyer_seq)
  returning id into v_buyer_id;

  insert into session_state_snapshots (session_id, message_id, interest, trust, confusion,
                                       buying_intent, objection_likelihood, momentum,
                                       prompt_version, sequence_index)
  values (p_session_id, v_buyer_id, p_interest, p_trust, p_confusion, p_buying_intent,
          p_objection_likelihood, p_momentum, p_prompt_version, v_buyer_seq);

  if p_attachment_upload_ids is not null and cardinality(p_attachment_upload_ids) > 0 then
    insert into session_message_attachments (message_id, upload_id)
    select p_user_message_id, u from unnest(p_attachment_upload_ids) as u;
  end if;

  if p_evaluation_id is not null then
    update ai_scoring_evaluations
       set accepted_delta = p_accepted_delta, message_id = p_user_message_id
     where id = p_evaluation_id;
  end if;

  return query select p_user_message_id, v_buyer_id, v_buyer_seq;
end;
$$;

create or replace function create_active_session(
  p_user_id uuid,
  p_workspace_id uuid,
  p_scenario_type text,
  p_pressure_modifiers jsonb,
  p_difficulty text,
  p_persona_id uuid,
  p_persona_snapshot jsonb,
  p_title text,
  p_interest numeric,
  p_trust numeric,
  p_goal_type text,
  p_goal_text text,
  p_retry_of_session_id uuid
) returns uuid
language plpgsql
as $$
declare
  v_id uuid;
begin
  insert into practice_sessions (user_id, workspace_id, persona_id, persona_snapshot, scenario_type,
                                 pressure_modifiers, difficulty_level, title, status, started_at,
                                 retry_of_session_id, next_sequence_index)
  values (p_user_id, p_workspace_id, p_persona_id, p_persona_snapshot,
          p_scenario_type::scenario_type, coalesce(p_pressure_modifiers, '[]'::jsonb),
          p_difficulty, p_title, 'active', now(), p_retry_of_session_id, 0)
  returning id into v_id;

  insert into session_state_snapshots (session_id, interest, trust, confusion, buying_intent,
                                       objection_likelihood, momentum, prompt_version, sequence_index)
  values (v_id, p_interest, p_trust, 0, 0, 0, 0, 'baseline', 0);

  if p_goal_type is not null then
    insert into session_goals (session_id, goal_type, custom_text)
    values (v_id, p_goal_type, p_goal_text);
  end if;

  return v_id;
end;
$$;

create or replace function upsert_context_summary(p_session_id uuid, p_summary text, p_up_to integer)
returns boolean
language plpgsql
as $$
declare
  v_rows integer;
begin
  insert into session_context_summaries (session_id, summary_text, covers_up_to_sequence_index)
  values (p_session_id, p_summary, p_up_to)
  on conflict (session_id) do update
     set summary_text = excluded.summary_text,
         covers_up_to_sequence_index = excluded.covers_up_to_sequence_index,
         created_at = now()
   where session_context_summaries.covers_up_to_sequence_index < excluded.covers_up_to_sequence_index;
  get diagnostics v_rows = row_count;
  return v_rows > 0;
end;
$$;

-- Completed sessions whose debrief never got generated (e.g. the queue was down at
-- end time). Used by the sweep_missing_debriefs maintenance job (audit PS-05).
create or replace function sessions_missing_debriefs(p_min_age interval, p_max_age interval, p_limit integer)
returns table (id uuid, workspace_id uuid)
language sql
stable
as $$
  select s.id, s.workspace_id
    from practice_sessions s
   where s.status = 'completed'
     and s.completed_at < now() - p_min_age
     and s.completed_at > now() - p_max_age
     and exists (select 1 from session_messages m where m.session_id = s.id and m.role = 'user')
     and not exists (select 1 from session_debriefs d where d.session_id = s.id)
   order by s.completed_at
   limit p_limit;
$$;
