-- =============================================================================
-- 0021: atomic demo message cap and one-shot demo conversion
-- =============================================================================
-- Audit findings DM-01, DM-02, DM-03.
--  * The 8-message cap was enforced by counting the messages array read
--    before the AI call and writing the whole array back afterwards, so
--    parallel requests all passed the check. claim_demo_message() makes the
--    check-and-increment a single UPDATE, taken *before* the AI call.
--  * convertDemo() could be repeated with the same token. claim_demo_conversion()
--    claims it atomically and import_demo_session() performs the whole import
--    (persona, session, messages, demo marked converted) in one transaction.
-- =============================================================================

alter table demo_sessions
  add column if not exists user_message_count integer not null default 0,
  add column if not exists category text not null default 'saas',
  add column if not exists conversion_claimed_at timestamptz;

update demo_sessions
set user_message_count = (
  select count(*) from jsonb_array_elements(messages) m where m->>'role' = 'user'
);

create or replace function claim_demo_message(p_token_hash text, p_cap integer)
returns table (id uuid, persona_snapshot jsonb, messages jsonb, user_message_count integer)
language sql
as $$
  update demo_sessions d
     set user_message_count = d.user_message_count + 1
   where d.demo_token_hash = p_token_hash
     and d.expires_at > now()
     and d.converted_to_user_id is null
     and d.user_message_count < p_cap
  returning d.id, d.persona_snapshot, d.messages, d.user_message_count;
$$;

create or replace function release_demo_message(p_demo_id uuid)
returns void
language sql
as $$
  update demo_sessions
     set user_message_count = greatest(0, user_message_count - 1)
   where id = p_demo_id;
$$;

create or replace function append_demo_turn(
  p_demo_id uuid, p_user_content text, p_buyer_content text, p_monologue text
) returns void
language sql
as $$
  update demo_sessions
     set messages = messages || jsonb_build_array(
           jsonb_build_object('role', 'user', 'content', p_user_content),
           jsonb_build_object('role', 'buyer', 'content', p_buyer_content,
                              'internal_monologue', p_monologue)
         )
   where id = p_demo_id;
$$;

-- A claim older than 10 minutes is treated as abandoned (e.g. the process
-- died mid-conversion) and may be re-claimed.
create or replace function claim_demo_conversion(p_token_hash text)
returns table (id uuid, persona_snapshot jsonb, messages jsonb, category text)
language sql
as $$
  update demo_sessions d
     set conversion_claimed_at = now()
   where d.demo_token_hash = p_token_hash
     and d.expires_at > now()
     and d.converted_to_user_id is null
     and (d.conversion_claimed_at is null
          or d.conversion_claimed_at < now() - interval '10 minutes')
  returning d.id, d.persona_snapshot, d.messages, d.category;
$$;

create or replace function release_demo_conversion(p_demo_id uuid)
returns void
language sql
as $$
  update demo_sessions
     set conversion_claimed_at = null
   where id = p_demo_id and converted_to_user_id is null;
$$;

create or replace function import_demo_session(
  p_demo_id uuid, p_user_id uuid, p_workspace_id uuid, p_converted_retention interval
) returns uuid
language plpgsql
as $$
declare
  v_demo demo_sessions%rowtype;
  v_persona_id uuid;
  v_session_id uuid;
begin
  select * into v_demo from demo_sessions where id = p_demo_id for update;
  if not found then
    raise exception 'demo session % not found', p_demo_id;
  end if;
  if v_demo.converted_to_user_id is not null then
    raise exception 'demo session % already converted', p_demo_id;
  end if;

  insert into personas (workspace_id, created_by_user_id, name, role, main_pain,
                        skepticism_about, communication_style, source_type,
                        reusable, generation_status)
  values (p_workspace_id, p_user_id,
          v_demo.persona_snapshot->>'name',
          coalesce(v_demo.persona_snapshot->>'role', ''),
          coalesce(v_demo.persona_snapshot->>'main_pain', ''),
          coalesce(v_demo.persona_snapshot->>'skepticism_about', ''),
          v_demo.persona_snapshot->>'communication_style',
          'generated', true, 'ready')
  returning personas.id into v_persona_id;

  insert into practice_sessions (user_id, workspace_id, persona_id, persona_snapshot,
                                 scenario_type, status, title, is_demo, completed_at,
                                 next_sequence_index)
  values (p_user_id, p_workspace_id, v_persona_id, v_demo.persona_snapshot,
          'cold_open', 'completed', 'Your first practice session (from demo)', true, now(),
          jsonb_array_length(v_demo.messages))
  returning practice_sessions.id into v_session_id;

  insert into session_messages (session_id, role, content, internal_monologue, sequence_index)
  select v_session_id,
         (m.value->>'role')::message_role,
         m.value->>'content',
         m.value->>'internal_monologue',
         (m.ordinality - 1)::integer
    from jsonb_array_elements(v_demo.messages) with ordinality as m(value, ordinality);

  update demo_sessions
     set converted_to_user_id = p_user_id,
         expires_at = now() + p_converted_retention
   where id = p_demo_id;

  return v_session_id;
end;
$$;
