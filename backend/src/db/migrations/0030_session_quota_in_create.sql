-- BL-11: the monthly session limit is enforced INSIDE session creation, atomically. The route-level
-- entitlement check stays as a fast, friendly early exit, but two concurrent requests can both pass it;
-- this function serialises creation per workspace (advisory lock), counts only sessions that really
-- happened (active/completed — never abandoned/pending leftovers) inside the billing window, and refuses
-- the one that would exceed the limit.
drop function if exists create_active_session(uuid, uuid, text, jsonb, text, uuid, jsonb, text, numeric, numeric, text, text, uuid);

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
  p_retry_of_session_id uuid,
  p_session_limit integer default null,
  p_period_start timestamptz default null
) returns uuid
language plpgsql
as $$
declare
  v_id uuid;
  v_used integer;
begin
  if p_session_limit is not null then
    perform pg_advisory_xact_lock(hashtext('session-quota:' || p_workspace_id::text));
    select count(*) into v_used
      from practice_sessions
     where workspace_id = p_workspace_id
       and status in ('active', 'completed')
       and created_at >= coalesce(p_period_start, date_trunc('month', now() at time zone 'utc') at time zone 'utc');
    if v_used >= p_session_limit then
      raise exception 'SESSION_LIMIT_REACHED';
    end if;
  end if;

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
