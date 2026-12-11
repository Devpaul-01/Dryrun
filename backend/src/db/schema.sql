-- =============================================================================
-- DryRun — canonical database schema (GENERATED — do not edit by hand)
-- =============================================================================
-- Produced by `npm run schema:generate` (backend/scripts/schema.ts): every migration in
-- backend/src/db/migrations/ is applied in order to an empty Postgres 16 database, then
--   pg_dump --schema-only --schema=public --no-owner --no-privileges
-- is run and normalised. CI runs `npm run schema:check` and fails if this file differs, so it cannot silently
-- drift from the migrations again. To change the schema, add a migration and regenerate.
--
-- Notes:
--  * 0011_realtime_broadcast_authorization.sql only touches Supabase's own `realtime` schema and is skipped
--    here (as in the test harness); it is not part of the public schema.
--  * Supabase-managed pieces (auth.users, auth.uid()) are stubbed by the harness and are not dumped.
-- =============================================================================

--
-- PostgreSQL database dump
--

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: public; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA public;

--
-- Name: SCHEMA public; Type: COMMENT; Schema: -; Owner: -
--

COMMENT ON SCHEMA public IS 'standard public schema';

--
-- Name: av_scan_status; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.av_scan_status AS ENUM (
    'pending',
    'clean',
    'flagged',
    'scan_error'
);

--
-- Name: invite_status; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.invite_status AS ENUM (
    'pending',
    'accepted',
    'expired',
    'revoked'
);

--
-- Name: message_role; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.message_role AS ENUM (
    'user',
    'buyer',
    'system'
);

--
-- Name: monologue_severity; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.monologue_severity AS ENUM (
    'positive',
    'neutral',
    'negative'
);

--
-- Name: persona_generation_status; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.persona_generation_status AS ENUM (
    'generating',
    'ready',
    'failed'
);

--
-- Name: persona_source_kind; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.persona_source_kind AS ENUM (
    'pasted_text',
    'url',
    'upload'
);

--
-- Name: persona_source_status; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.persona_source_status AS ENUM (
    'pending',
    'extracted',
    'extraction_failed',
    'synthesized'
);

--
-- Name: persona_source_type; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.persona_source_type AS ENUM (
    'generated',
    'linkedin_text',
    'company_url',
    'sales_page',
    'job_description',
    'email_thread',
    'document',
    'image',
    'combined'
);

--
-- Name: scenario_type; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.scenario_type AS ENUM (
    'cold_open',
    'skeptic',
    'price_pushback',
    'bad_timing',
    'long_goodbye',
    'radio_silence',
    'drill'
);

--
-- Name: session_status; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.session_status AS ENUM (
    'pending',
    'active',
    'completed',
    'abandoned'
);

--
-- Name: subscription_status; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.subscription_status AS ENUM (
    'trialing',
    'active',
    'past_due',
    'canceled',
    'incomplete'
);

--
-- Name: upload_purpose; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.upload_purpose AS ENUM (
    'persona_source',
    'session_context'
);

--
-- Name: upload_status; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.upload_status AS ENUM (
    'uploaded',
    'processing',
    'processed',
    'failed'
);

--
-- Name: validation_status; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.validation_status AS ENUM (
    'accepted',
    'rejected_retried',
    'rejected_fallback'
);

--
-- Name: workspace_member_status; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.workspace_member_status AS ENUM (
    'active',
    'invited',
    'removed'
);

--
-- Name: workspace_role; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.workspace_role AS ENUM (
    'owner',
    'admin',
    'member'
);

--
-- Name: accept_workspace_invite(text, uuid, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.accept_workspace_invite(p_token_hash text, p_user_id uuid, p_user_email text) RETURNS TABLE(workspace_id uuid, already_member boolean)
    LANGUAGE plpgsql
    AS $$
#variable_conflict use_column
declare
  v_invite workspace_invites%rowtype;
  v_existing workspace_members%rowtype;
begin
  select * into v_invite from workspace_invites where token_hash = p_token_hash for update;
  if not found or v_invite.status <> 'pending' or v_invite.expires_at < now() then
    raise exception 'INVITE_INVALID';
  end if;
  if lower(btrim(v_invite.email)) <> lower(btrim(p_user_email)) then
    raise exception 'INVITE_EMAIL_MISMATCH';
  end if;

  select * into v_existing
    from workspace_members m
   where m.workspace_id = v_invite.workspace_id and m.user_id = p_user_id
   for update;

  if found and v_existing.status = 'active' then
    update workspace_invites set status = 'accepted' where id = v_invite.id;
    return query select v_invite.workspace_id, true;
    return;
  end if;

  insert into workspace_members (workspace_id, user_id, role, status, joined_at)
  values (v_invite.workspace_id, p_user_id, v_invite.role, 'active', now())
  on conflict (workspace_id, user_id)
  do update set role = excluded.role, status = 'active', joined_at = excluded.joined_at;

  update workspace_invites set status = 'accepted' where id = v_invite.id;
  return query select v_invite.workspace_id, false;
end;
$$;

--
-- Name: add_playbook_version(uuid, uuid, jsonb); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.add_playbook_version(p_playbook_id uuid, p_workspace_id uuid, p_content jsonb) RETURNS uuid
    LANGUAGE plpgsql
    AS $$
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

--
-- Name: allocate_session_sequence_index(uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.allocate_session_sequence_index(p_session_id uuid) RETURNS integer
    LANGUAGE sql
    AS $$
  update practice_sessions
  set next_sequence_index = next_sequence_index + 1
  where id = p_session_id
  returning next_sequence_index - 1;
$$;

--
-- Name: append_demo_turn(uuid, text, text, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.append_demo_turn(p_demo_id uuid, p_user_content text, p_buyer_content text, p_monologue text) RETURNS void
    LANGUAGE sql
    AS $$
  update demo_sessions
     set messages = messages || jsonb_build_array(
           jsonb_build_object('role', 'user', 'content', p_user_content),
           jsonb_build_object('role', 'buyer', 'content', p_buyer_content,
                              'internal_monologue', p_monologue)
         )
   where id = p_demo_id;
$$;

--
-- Name: claim_demo_conversion(text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.claim_demo_conversion(p_token_hash text) RETURNS TABLE(id uuid, persona_snapshot jsonb, messages jsonb, category text)
    LANGUAGE sql
    AS $$
  update demo_sessions d
     set conversion_claimed_at = now()
   where d.demo_token_hash = p_token_hash
     and d.expires_at > now()
     and d.converted_to_user_id is null
     and (d.conversion_claimed_at is null
          or d.conversion_claimed_at < now() - interval '10 minutes')
  returning d.id, d.persona_snapshot, d.messages, d.category;
$$;

--
-- Name: claim_demo_message(text, integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.claim_demo_message(p_token_hash text, p_cap integer) RETURNS TABLE(id uuid, persona_snapshot jsonb, messages jsonb, user_message_count integer)
    LANGUAGE sql
    AS $$
  update demo_sessions d
     set user_message_count = d.user_message_count + 1
   where d.demo_token_hash = p_token_hash
     and d.expires_at > now()
     and d.converted_to_user_id is null
     and d.user_message_count < p_cap
  returning d.id, d.persona_snapshot, d.messages, d.user_message_count;
$$;

--
-- Name: claim_refund(uuid, uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.claim_refund(p_payment_id uuid, p_subscription_id uuid) RETURNS jsonb
    LANGUAGE plpgsql
    AS $$
declare
  v_tx payment_transactions%rowtype;
begin
  select * into v_tx from payment_transactions
   where id = p_payment_id and subscription_id = p_subscription_id
   for update;
  if not found then
    raise exception 'REFUND_PAYMENT_NOT_FOUND';
  end if;
  if v_tx.status <> 'successful' then
    raise exception 'REFUND_NOT_ALLOWED:%', v_tx.status;
  end if;
  if v_tx.provider_tx_id is null then
    raise exception 'REFUND_NOT_TRACKED';
  end if;
  update payment_transactions set status = 'refunding' where id = p_payment_id;
  return jsonb_build_object('provider_tx_id', v_tx.provider_tx_id, 'amount', v_tx.amount, 'workspace_id', v_tx.workspace_id);
end;
$$;

--
-- Name: complete_refund(uuid, uuid, uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.complete_refund(p_payment_id uuid, p_subscription_id uuid, p_actor uuid) RETURNS void
    LANGUAGE plpgsql
    AS $$
declare
  v_tx payment_transactions%rowtype;
begin
  select * into v_tx from payment_transactions where id = p_payment_id for update;
  if not found or v_tx.status <> 'refunding' then
    raise exception 'REFUND_NOT_IN_PROGRESS';
  end if;
  update payment_transactions set status = 'refunded' where id = p_payment_id;
  update subscriptions set status = 'canceled', canceled_at = now() where id = p_subscription_id;
  insert into audit_log (actor_user_id, workspace_id, action, target_type, target_id, metadata)
  values (p_actor, v_tx.workspace_id, 'subscription_refunded', 'subscription', p_subscription_id,
          jsonb_build_object('paymentTransactionId', p_payment_id, 'providerTxId', v_tx.provider_tx_id, 'amount', v_tx.amount));
end;
$$;

--
-- Name: create_active_session(uuid, uuid, text, jsonb, text, uuid, jsonb, text, numeric, numeric, text, text, uuid, integer, timestamp with time zone); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.create_active_session(p_user_id uuid, p_workspace_id uuid, p_scenario_type text, p_pressure_modifiers jsonb, p_difficulty text, p_persona_id uuid, p_persona_snapshot jsonb, p_title text, p_interest numeric, p_trust numeric, p_goal_type text, p_goal_text text, p_retry_of_session_id uuid, p_session_limit integer DEFAULT NULL::integer, p_period_start timestamp with time zone DEFAULT NULL::timestamp with time zone) RETURNS uuid
    LANGUAGE plpgsql
    AS $$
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

--
-- Name: create_persona_from_source(uuid, uuid, text, public.persona_source_kind, text, text, uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.create_persona_from_source(p_workspace_id uuid, p_user_id uuid, p_scenario_type text, p_source_kind public.persona_source_kind, p_pasted_text text, p_url text, p_upload_id uuid) RETURNS jsonb
    LANGUAGE plpgsql
    AS $$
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

--
-- Name: create_playbook_with_version(uuid, uuid, text, uuid, uuid, jsonb); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.create_playbook_with_version(p_workspace_id uuid, p_user_id uuid, p_title text, p_source_session_id uuid, p_persona_id uuid, p_content jsonb) RETURNS uuid
    LANGUAGE plpgsql
    AS $$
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

--
-- Name: goal_achievement_rates(uuid, uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.goal_achievement_rates(p_user_id uuid, p_workspace_id uuid) RETURNS TABLE(goal_type text, total integer, achieved integer)
    LANGUAGE sql STABLE
    AS $$
  select g.goal_type::text, count(*)::integer, count(*) filter (where g.goal_achieved is true)::integer
    from session_goals g
    join practice_sessions s on s.id = g.session_id
   where s.user_id = p_user_id and s.workspace_id = p_workspace_id
   group by g.goal_type
   order by g.goal_type;
$$;

--
-- Name: import_demo_session(uuid, uuid, uuid, interval); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.import_demo_session(p_demo_id uuid, p_user_id uuid, p_workspace_id uuid, p_converted_retention interval) RETURNS uuid
    LANGUAGE plpgsql
    AS $$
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

--
-- Name: is_active_workspace_member(uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.is_active_workspace_member(p_workspace_id uuid) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
  select exists (
    select 1
      from public.workspace_members m
     where m.workspace_id = p_workspace_id
       and m.user_id = auth.uid()
       and m.status = 'active'
  );
$$;

--
-- Name: provision_user_workspace(uuid, text, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.provision_user_workspace(p_user_id uuid, p_email text, p_display_name text) RETURNS boolean
    LANGUAGE plpgsql
    AS $$
declare
  v_workspace_id uuid;
begin
  perform pg_advisory_xact_lock(hashtext('provision_user:' || p_user_id::text));

  if exists (select 1 from users where id = p_user_id) then
    return false;
  end if;

  insert into workspaces (name)
  values (case when p_display_name is not null and p_display_name <> ''
               then p_display_name || '''s Workspace' else 'My Workspace' end)
  returning id into v_workspace_id;

  insert into users (id, email, display_name, current_workspace_id)
  values (p_user_id, p_email, nullif(p_display_name, ''), v_workspace_id);

  update workspaces set owner_user_id = p_user_id where id = v_workspace_id;

  insert into workspace_members (workspace_id, user_id, role, status, joined_at)
  values (v_workspace_id, p_user_id, 'owner', 'active', now());

  return true;
end;
$$;

--
-- Name: purge_account(uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.purge_account(p_user_id uuid) RETURNS void
    LANGUAGE plpgsql
    AS $$
begin
  -- Last line of defence: never purge an owner whose workspace still has other active members.
  if exists (
    select 1
      from workspaces w
     where w.owner_user_id = p_user_id
       and exists (
         select 1 from workspace_members m
          where m.workspace_id = w.id and m.status = 'active' and m.user_id <> p_user_id
       )
  ) then
    raise exception 'PURGE_BLOCKED';
  end if;

  -- Workspaces the user solely owns are deleted (ownerless + memberless otherwise).
  delete from workspaces where owner_user_id = p_user_id;
  -- Invites they sent (invited_by is NOT NULL with no delete action).
  delete from workspace_invites where invited_by = p_user_id;
  -- Everything else hangs off users(id) with CASCADE / SET NULL (migrations 0002-0017).
  delete from users where id = p_user_id;
end;
$$;

--
-- Name: purge_ai_scoring_evaluations(timestamp with time zone, timestamp with time zone, integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.purge_ai_scoring_evaluations(p_before timestamp with time zone, p_flagged_before timestamp with time zone, p_limit integer DEFAULT 5000) RETURNS integer
    LANGUAGE plpgsql
    AS $$
declare v_n integer;
begin
  with doomed as (
    select id from ai_scoring_evaluations
     where (created_at < p_before and flagged_for_review = false)
        or created_at < p_flagged_before
     order by created_at
     limit p_limit
  )
  delete from ai_scoring_evaluations e using doomed d where e.id = d.id;
  get diagnostics v_n = row_count;
  return v_n;
end;
$$;

--
-- Name: purge_notifications_log(timestamp with time zone, integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.purge_notifications_log(p_before timestamp with time zone, p_limit integer DEFAULT 5000) RETURNS integer
    LANGUAGE plpgsql
    AS $$
declare v_n integer;
begin
  with doomed as (
    select id from notifications_log where created_at < p_before order by created_at limit p_limit
  )
  delete from notifications_log n using doomed d where n.id = d.id;
  get diagnostics v_n = row_count;
  return v_n;
end;
$$;

--
-- Name: recompute_user_skill_trend(uuid, uuid, integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.recompute_user_skill_trend(p_user_id uuid, p_workspace_id uuid, p_keep_days integer DEFAULT 400) RETURNS numeric
    LANGUAGE plpgsql
    AS $$
declare
  v_n integer;
  v_avg numeric;
begin
  select count(*), avg(s.composite_score) into v_n, v_avg
    from (
      select ss.composite_score
        from session_skill_scores ss
        join practice_sessions ps on ps.id = ss.session_id
       where ps.user_id = p_user_id and ps.workspace_id = p_workspace_id
       order by ps.completed_at desc nulls last
       limit 30
    ) s;
  if v_n = 0 then
    return null;
  end if;

  insert into user_skill_trend (user_id, workspace_id, composite_avg, period_start, period_end, sessions_count, period_day)
  values (p_user_id, p_workspace_id, round(v_avg, 2), now() - interval '30 days', now(), v_n, (now() at time zone 'utc')::date)
  on conflict (user_id, workspace_id, period_day) do update
    set composite_avg = excluded.composite_avg,
        period_start = excluded.period_start,
        period_end = excluded.period_end,
        sessions_count = excluded.sessions_count;

  delete from user_skill_trend
   where user_id = p_user_id and workspace_id = p_workspace_id
     and period_day < (now() at time zone 'utc')::date - p_keep_days;

  return round(v_avg, 2);
end;
$$;

--
-- Name: reconcile_successful_payment(uuid, uuid, text, numeric, text, text, text, jsonb, public.subscription_status, timestamp with time zone, timestamp with time zone, boolean, text, uuid, jsonb, uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.reconcile_successful_payment(p_subscription_id uuid, p_workspace_id uuid, p_provider_tx_ref text, p_amount numeric, p_currency text, p_card_token text, p_provider_tx_id text, p_raw_payload jsonb, p_new_status public.subscription_status, p_new_period_start timestamp with time zone, p_new_period_end timestamp with time zone, p_clear_pending_tx_ref boolean, p_audit_action text, p_audit_actor_user_id uuid, p_audit_metadata jsonb, p_new_plan_id uuid DEFAULT NULL::uuid) RETURNS uuid
    LANGUAGE plpgsql
    AS $$
declare
  v_payment_id uuid;
begin
  -- Record the payment first: if it already exists this call is a replay.
  insert into payment_transactions (
    workspace_id, subscription_id, provider_tx_ref, amount, currency,
    status, card_token, provider_tx_id, raw_payload
  ) values (
    p_workspace_id, p_subscription_id, p_provider_tx_ref, p_amount, p_currency,
    'successful', p_card_token, p_provider_tx_id, p_raw_payload
  )
  on conflict (provider_tx_ref) do nothing
  returning id into v_payment_id;

  if v_payment_id is null then
    select id into v_payment_id
    from payment_transactions
    where provider_tx_ref = p_provider_tx_ref;
    return v_payment_id;
  end if;

  update subscriptions
  set
    status = p_new_status,
    current_period_start = coalesce(p_new_period_start, current_period_start),
    current_period_end = coalesce(p_new_period_end, current_period_end),
    pending_tx_ref = case when p_clear_pending_tx_ref then null else pending_tx_ref end,
    plan_id = coalesce(p_new_plan_id, plan_id),
    pending_plan_id = case when p_new_plan_id is not null then null else pending_plan_id end
  where id = p_subscription_id;

  if p_new_status = 'active' then
    update subscriptions
    set status = 'canceled', canceled_at = now()
    where workspace_id = p_workspace_id
      and id <> p_subscription_id
      and status = 'past_due';
  end if;

  if p_audit_action is not null then
    insert into audit_log (workspace_id, actor_user_id, action, target_type, target_id, metadata)
    values (
      p_workspace_id, p_audit_actor_user_id, p_audit_action, 'subscription',
      p_subscription_id, coalesce(p_audit_metadata, '{}'::jsonb)
    );
  end if;

  return v_payment_id;
end;
$$;

--
-- Name: record_session_turn(uuid, uuid, integer, uuid, text, text, text, text, text, numeric, numeric, numeric, numeric, numeric, numeric, text, uuid[], uuid, jsonb); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.record_session_turn(p_session_id uuid, p_user_id uuid, p_expected_next_seq integer, p_user_message_id uuid, p_user_content text, p_client_message_id text, p_buyer_content text, p_internal_monologue text, p_monologue_severity text, p_interest numeric, p_trust numeric, p_confusion numeric, p_buying_intent numeric, p_objection_likelihood numeric, p_momentum numeric, p_prompt_version text, p_attachment_upload_ids uuid[], p_evaluation_id uuid, p_accepted_delta jsonb) RETURNS TABLE(user_message_id uuid, buyer_message_id uuid, buyer_seq integer)
    LANGUAGE plpgsql
    AS $$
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

--
-- Name: release_demo_conversion(uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.release_demo_conversion(p_demo_id uuid) RETURNS void
    LANGUAGE sql
    AS $$
  update demo_sessions
     set conversion_claimed_at = null
   where id = p_demo_id and converted_to_user_id is null;
$$;

--
-- Name: release_demo_message(uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.release_demo_message(p_demo_id uuid) RETURNS void
    LANGUAGE sql
    AS $$
  update demo_sessions
     set user_message_count = greatest(0, user_message_count - 1)
   where id = p_demo_id;
$$;

--
-- Name: release_refund(uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.release_refund(p_payment_id uuid) RETURNS void
    LANGUAGE plpgsql
    AS $$
begin
  update payment_transactions set status = 'successful' where id = p_payment_id and status = 'refunding';
end;
$$;

--
-- Name: replace_curriculum_plan(uuid, uuid, text, jsonb, timestamp with time zone); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.replace_curriculum_plan(p_user_id uuid, p_workspace_id uuid, p_weakness text, p_sessions jsonb, p_expires_at timestamp with time zone) RETURNS uuid
    LANGUAGE plpgsql
    AS $$
declare
  v_id uuid;
begin
  perform pg_advisory_xact_lock(hashtext('curriculum:' || p_user_id::text || ':' || p_workspace_id::text));

  update curriculum_plans
     set status = 'superseded'
   where user_id = p_user_id and workspace_id = p_workspace_id and status = 'active';

  insert into curriculum_plans (user_id, workspace_id, weakness_identified, sessions, expires_at, status)
  values (p_user_id, p_workspace_id, p_weakness, p_sessions, p_expires_at, 'active')
  returning id into v_id;

  return v_id;
end;
$$;

--
-- Name: scenario_type_to_text(public.scenario_type); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.scenario_type_to_text(public.scenario_type) RETURNS text
    LANGUAGE sql IMMUTABLE
    AS $_$ select $1::text $_$;

--
-- Name: sessions_missing_debriefs(interval, interval, integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.sessions_missing_debriefs(p_min_age interval, p_max_age interval, p_limit integer) RETURNS TABLE(id uuid, workspace_id uuid)
    LANGUAGE sql STABLE
    AS $$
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

--
-- Name: set_system_config(text, jsonb, uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.set_system_config(p_key text, p_value jsonb, p_actor uuid) RETURNS jsonb
    LANGUAGE plpgsql
    AS $$
declare
  v_old jsonb;
begin
  select value into v_old from system_config where key = p_key for update;

  insert into system_config (key, value, updated_at, updated_by)
  values (p_key, p_value, now(), p_actor)
  on conflict (key) do update
    set value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by;

  insert into audit_log (actor_user_id, action, target_type, metadata)
  values (p_actor, 'system_config_changed', 'system_config',
          jsonb_build_object('key', p_key, 'old_value', v_old, 'new_value', p_value));

  return v_old;
end;
$$;

--
-- Name: set_updated_at(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.set_updated_at() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
begin
  new.updated_at = now();
  return new;
end;
$$;

--
-- Name: transfer_workspace_ownership(uuid, uuid, uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.transfer_workspace_ownership(p_workspace_id uuid, p_new_owner uuid, p_current_owner uuid) RETURNS void
    LANGUAGE plpgsql
    AS $$
declare
  v_owner uuid;
begin
  select owner_user_id into v_owner from workspaces where id = p_workspace_id for update;
  if not found then
    raise exception 'WORKSPACE_NOT_FOUND';
  end if;
  if v_owner is distinct from p_current_owner then
    raise exception 'NOT_OWNER';
  end if;
  if p_new_owner = p_current_owner then
    raise exception 'NEW_OWNER_INVALID';
  end if;
  if not exists (
    select 1 from workspace_members
     where workspace_id = p_workspace_id and user_id = p_new_owner and status = 'active'
  ) then
    raise exception 'NEW_OWNER_INVALID';
  end if;

  update workspaces set owner_user_id = p_new_owner where id = p_workspace_id;
  update workspace_members set role = 'owner' where workspace_id = p_workspace_id and user_id = p_new_owner;
  update workspace_members set role = 'admin' where workspace_id = p_workspace_id and user_id = p_current_owner;

  insert into audit_log (actor_user_id, workspace_id, action, target_type, target_id, metadata)
  values (p_current_owner, p_workspace_id, 'ownership_transferred', 'workspace', p_workspace_id,
          jsonb_build_object('newOwnerUserId', p_new_owner));
end;
$$;

--
-- Name: upsert_context_summary(uuid, text, integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.upsert_context_summary(p_session_id uuid, p_summary text, p_up_to integer) RETURNS boolean
    LANGUAGE plpgsql
    AS $$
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

--
-- Name: user_skill_trend_set_day(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.user_skill_trend_set_day() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
begin
  new.period_day := coalesce(new.period_day, (new.period_end at time zone 'utc')::date);
  return new;
end;
$$;

--
-- Name: workspace_team_progress(uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.workspace_team_progress(p_workspace_id uuid) RETURNS TABLE(team_average numeric, member_count integer)
    LANGUAGE sql STABLE
    AS $$
  with latest as (
    select distinct on (t.user_id) t.user_id, t.composite_avg
      from user_skill_trend t
      join users u on u.id = t.user_id and u.deleted_at is null
     where t.workspace_id = p_workspace_id
     order by t.user_id, t.period_start desc
  )
  select avg(composite_avg)::numeric, count(*)::integer from latest;
$$;

SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: ai_scoring_evaluations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ai_scoring_evaluations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    session_id uuid,
    message_id uuid,
    raw_response jsonb NOT NULL,
    validation_status public.validation_status NOT NULL,
    accepted_delta jsonb,
    reasoning text NOT NULL,
    prompt_version text NOT NULL,
    flagged_for_review boolean DEFAULT false NOT NULL,
    sampled_for_human_review boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: ai_usage_log; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ai_usage_log (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workspace_id uuid NOT NULL,
    call_type text NOT NULL,
    provider text NOT NULL,
    model text NOT NULL,
    tokens_in integer DEFAULT 0 NOT NULL,
    tokens_out integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: analytics_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.analytics_events (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid,
    workspace_id uuid,
    session_id uuid,
    event_name text NOT NULL,
    properties jsonb DEFAULT '{}'::jsonb NOT NULL,
    occurred_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: audit_log; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.audit_log (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    actor_user_id uuid,
    workspace_id uuid,
    action text NOT NULL,
    target_type text NOT NULL,
    target_id uuid,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: badges; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.badges (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    workspace_id uuid,
    badge_type text NOT NULL,
    badge_label text NOT NULL,
    badge_description text,
    earned_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: curriculum_plans; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.curriculum_plans (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    workspace_id uuid NOT NULL,
    weakness_identified text,
    sessions jsonb DEFAULT '[]'::jsonb NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    expires_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: demo_sessions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.demo_sessions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    demo_token_hash text NOT NULL,
    ip_hash text NOT NULL,
    fingerprint_hash text NOT NULL,
    persona_snapshot jsonb NOT NULL,
    messages jsonb DEFAULT '[]'::jsonb NOT NULL,
    converted_to_user_id uuid,
    expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    user_message_count integer DEFAULT 0 NOT NULL,
    category text DEFAULT 'saas'::text NOT NULL,
    conversion_claimed_at timestamp with time zone
);

--
-- Name: email_verification_tokens; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.email_verification_tokens (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    token_hash text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    consumed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: notification_preferences; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.notification_preferences (
    user_id uuid NOT NULL,
    weekly_summary_enabled boolean DEFAULT true NOT NULL,
    async_ready_push_enabled boolean DEFAULT false NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: notifications_log; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.notifications_log (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    channel text NOT NULL,
    type text NOT NULL,
    payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    read_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    dedupe_key text,
    delivered_at timestamp with time zone,
    delivery_error text
);

--
-- Name: password_reset_tokens; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.password_reset_tokens (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    token_hash text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    consumed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: payment_transactions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.payment_transactions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workspace_id uuid NOT NULL,
    subscription_id uuid,
    provider_tx_ref text NOT NULL,
    amount numeric(10,2),
    currency text,
    status text NOT NULL,
    raw_payload jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    card_token text,
    provider_tx_id text
);

--
-- Name: persona_sources; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.persona_sources (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    persona_id uuid NOT NULL,
    source_kind public.persona_source_kind NOT NULL,
    raw_reference text NOT NULL,
    extracted_text text,
    status public.persona_source_status DEFAULT 'pending'::public.persona_source_status NOT NULL,
    contains_flagged_pii boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    scenario_type text
);

--
-- Name: personas; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.personas (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workspace_id uuid NOT NULL,
    created_by_user_id uuid,
    name text NOT NULL,
    role text NOT NULL,
    company_context text,
    main_pain text DEFAULT ''::text NOT NULL,
    skepticism_about text DEFAULT ''::text NOT NULL,
    communication_style text DEFAULT 'professional and direct'::text,
    hidden_motivations jsonb DEFAULT '[]'::jsonb NOT NULL,
    source_type public.persona_source_type DEFAULT 'generated'::public.persona_source_type NOT NULL,
    reusable boolean DEFAULT true NOT NULL,
    deleted_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    search_vector tsvector GENERATED ALWAYS AS (to_tsvector('english'::regconfig, ((((COALESCE(name, ''::text) || ' '::text) || COALESCE(role, ''::text)) || ' '::text) || COALESCE(company_context, ''::text)))) STORED,
    generation_status public.persona_generation_status DEFAULT 'ready'::public.persona_generation_status NOT NULL,
    generation_error text
);

--
-- Name: plans; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.plans (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    key text NOT NULL,
    name text NOT NULL,
    price_amount numeric(10,2) NOT NULL,
    currency text DEFAULT 'USD'::text NOT NULL,
    billing_interval text DEFAULT 'monthly'::text NOT NULL,
    seat_based boolean DEFAULT false NOT NULL,
    session_limit_per_month integer,
    features jsonb DEFAULT '{}'::jsonb NOT NULL,
    is_active boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: playbook_versions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.playbook_versions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    playbook_id uuid NOT NULL,
    version_number integer NOT NULL,
    opening_message text NOT NULL,
    discovery_questions jsonb DEFAULT '[]'::jsonb NOT NULL,
    objection_responses jsonb DEFAULT '[]'::jsonb NOT NULL,
    closing_cta text NOT NULL,
    key_insight text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: playbooks; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.playbooks (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workspace_id uuid NOT NULL,
    created_by_user_id uuid,
    title text NOT NULL,
    current_version_id uuid,
    share_token text,
    share_attribution_enabled boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    source_session_id uuid,
    persona_id uuid
);

--
-- Name: practice_profiles; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.practice_profiles (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    workspace_id uuid NOT NULL,
    product_description text NOT NULL,
    target_audience text NOT NULL,
    tone_preference text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: practice_sessions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.practice_sessions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    workspace_id uuid NOT NULL,
    persona_id uuid,
    persona_snapshot jsonb,
    scenario_type public.scenario_type NOT NULL,
    pressure_modifiers jsonb DEFAULT '[]'::jsonb NOT NULL,
    difficulty_level text DEFAULT 'standard'::text NOT NULL,
    title text,
    status public.session_status DEFAULT 'pending'::public.session_status NOT NULL,
    archived_at timestamp with time zone,
    is_demo boolean DEFAULT false NOT NULL,
    retry_of_session_id uuid,
    goal_achieved boolean,
    started_at timestamp with time zone,
    completed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    search_vector tsvector GENERATED ALWAYS AS (to_tsvector('english'::regconfig, ((COALESCE(title, ''::text) || ' '::text) || COALESCE(public.scenario_type_to_text(scenario_type), ''::text)))) STORED,
    next_sequence_index integer DEFAULT 0 NOT NULL
);

--
-- Name: push_receipts_pending; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.push_receipts_pending (
    ticket_id text NOT NULL,
    token text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: push_tokens; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.push_tokens (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    token text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: session_context_summaries; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.session_context_summaries (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    session_id uuid NOT NULL,
    summary_text text NOT NULL,
    covers_up_to_sequence_index integer NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: session_debriefs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.session_debriefs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    session_id uuid NOT NULL,
    strength text NOT NULL,
    improvement text NOT NULL,
    coachable_moment text NOT NULL,
    goal_reference text,
    generated_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: session_goals; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.session_goals (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    session_id uuid NOT NULL,
    goal_type text NOT NULL,
    custom_text text,
    goal_progress numeric(5,2),
    goal_achieved boolean,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: session_message_attachments; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.session_message_attachments (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    message_id uuid NOT NULL,
    upload_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: session_messages; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.session_messages (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    session_id uuid NOT NULL,
    role public.message_role NOT NULL,
    content text NOT NULL,
    internal_monologue text,
    monologue_severity public.monologue_severity,
    sequence_index integer NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    search_vector tsvector GENERATED ALWAYS AS (to_tsvector('english'::regconfig, COALESCE(content, ''::text))) STORED,
    client_message_id text
);

--
-- Name: session_retries; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.session_retries (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    original_session_id uuid NOT NULL,
    retry_session_id uuid NOT NULL,
    comparison jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: session_skill_scores; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.session_skill_scores (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    session_id uuid NOT NULL,
    clarity numeric(5,2) NOT NULL,
    value numeric(5,2) NOT NULL,
    discovery numeric(5,2) NOT NULL,
    objection_handling numeric(5,2) NOT NULL,
    brevity numeric(5,2) NOT NULL,
    cta_strength numeric(5,2) NOT NULL,
    composite_score numeric(5,2) NOT NULL,
    weakest_axis text,
    strongest_axis text,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: session_state_snapshots; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.session_state_snapshots (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    session_id uuid NOT NULL,
    message_id uuid,
    interest numeric(5,2) NOT NULL,
    trust numeric(5,2) NOT NULL,
    confusion numeric(5,2) NOT NULL,
    buying_intent numeric(5,2) DEFAULT 0 NOT NULL,
    objection_likelihood numeric(5,2) DEFAULT 0 NOT NULL,
    momentum numeric(5,2) DEFAULT 0 NOT NULL,
    prompt_version text NOT NULL,
    sequence_index integer NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: subscriptions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.subscriptions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workspace_id uuid NOT NULL,
    plan_id uuid NOT NULL,
    provider text DEFAULT 'flutterwave'::text NOT NULL,
    provider_customer_id text,
    provider_subscription_id text,
    status public.subscription_status DEFAULT 'incomplete'::public.subscription_status NOT NULL,
    current_period_start timestamp with time zone,
    current_period_end timestamp with time zone,
    trial_ends_at timestamp with time zone,
    canceled_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    pending_tx_ref text,
    dunning_attempt integer DEFAULT 0 NOT NULL,
    dunning_started_at timestamp with time zone,
    next_dunning_at timestamp with time zone,
    pending_plan_id uuid
);

--
-- Name: system_config; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.system_config (
    key text NOT NULL,
    value jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_by uuid
);

--
-- Name: uploads; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.uploads (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workspace_id uuid NOT NULL,
    user_id uuid NOT NULL,
    purpose public.upload_purpose NOT NULL,
    storage_path text NOT NULL,
    original_filename text NOT NULL,
    mime_type text NOT NULL,
    size_bytes integer NOT NULL,
    av_scan_status public.av_scan_status DEFAULT 'pending'::public.av_scan_status NOT NULL,
    status public.upload_status DEFAULT 'uploaded'::public.upload_status NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: user_skill_trend; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_skill_trend (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    workspace_id uuid NOT NULL,
    composite_avg numeric(5,2) NOT NULL,
    period_start timestamp with time zone NOT NULL,
    period_end timestamp with time zone NOT NULL,
    sessions_count integer NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    period_day date NOT NULL
);

--
-- Name: users; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.users (
    id uuid NOT NULL,
    email text NOT NULL,
    display_name text,
    current_workspace_id uuid,
    email_verified_at timestamp with time zone,
    onboarding_completed_at timestamp with time zone,
    is_admin boolean DEFAULT false NOT NULL,
    deleted_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: webhook_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.webhook_events (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    provider text NOT NULL,
    provider_event_id text NOT NULL,
    event_type text NOT NULL,
    payload jsonb NOT NULL,
    processed boolean DEFAULT false NOT NULL,
    signature_verified boolean DEFAULT false NOT NULL,
    received_at timestamp with time zone DEFAULT now() NOT NULL,
    processed_at timestamp with time zone,
    attempts integer DEFAULT 0 NOT NULL,
    last_error text,
    last_enqueued_at timestamp with time zone,
    dead_lettered_at timestamp with time zone
);

--
-- Name: webhook_signature_failures; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.webhook_signature_failures (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    source_ip text,
    raw_headers jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: workspace_invites; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.workspace_invites (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workspace_id uuid NOT NULL,
    email text NOT NULL,
    role public.workspace_role DEFAULT 'member'::public.workspace_role NOT NULL,
    token_hash text NOT NULL,
    status public.invite_status DEFAULT 'pending'::public.invite_status NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    invited_by uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: workspace_members; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.workspace_members (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workspace_id uuid NOT NULL,
    user_id uuid NOT NULL,
    role public.workspace_role DEFAULT 'member'::public.workspace_role NOT NULL,
    status public.workspace_member_status DEFAULT 'active'::public.workspace_member_status NOT NULL,
    joined_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: workspaces; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.workspaces (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    owner_user_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: ai_scoring_evaluations ai_scoring_evaluations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ai_scoring_evaluations
    ADD CONSTRAINT ai_scoring_evaluations_pkey PRIMARY KEY (id);

--
-- Name: ai_usage_log ai_usage_log_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ai_usage_log
    ADD CONSTRAINT ai_usage_log_pkey PRIMARY KEY (id);

--
-- Name: analytics_events analytics_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.analytics_events
    ADD CONSTRAINT analytics_events_pkey PRIMARY KEY (id);

--
-- Name: audit_log audit_log_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.audit_log
    ADD CONSTRAINT audit_log_pkey PRIMARY KEY (id);

--
-- Name: badges badges_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.badges
    ADD CONSTRAINT badges_pkey PRIMARY KEY (id);

--
-- Name: curriculum_plans curriculum_plans_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.curriculum_plans
    ADD CONSTRAINT curriculum_plans_pkey PRIMARY KEY (id);

--
-- Name: demo_sessions demo_sessions_demo_token_hash_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.demo_sessions
    ADD CONSTRAINT demo_sessions_demo_token_hash_key UNIQUE (demo_token_hash);

--
-- Name: demo_sessions demo_sessions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.demo_sessions
    ADD CONSTRAINT demo_sessions_pkey PRIMARY KEY (id);

--
-- Name: email_verification_tokens email_verification_tokens_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.email_verification_tokens
    ADD CONSTRAINT email_verification_tokens_pkey PRIMARY KEY (id);

--
-- Name: email_verification_tokens email_verification_tokens_token_hash_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.email_verification_tokens
    ADD CONSTRAINT email_verification_tokens_token_hash_key UNIQUE (token_hash);

--
-- Name: notification_preferences notification_preferences_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.notification_preferences
    ADD CONSTRAINT notification_preferences_pkey PRIMARY KEY (user_id);

--
-- Name: notifications_log notifications_log_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.notifications_log
    ADD CONSTRAINT notifications_log_pkey PRIMARY KEY (id);

--
-- Name: password_reset_tokens password_reset_tokens_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.password_reset_tokens
    ADD CONSTRAINT password_reset_tokens_pkey PRIMARY KEY (id);

--
-- Name: password_reset_tokens password_reset_tokens_token_hash_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.password_reset_tokens
    ADD CONSTRAINT password_reset_tokens_token_hash_key UNIQUE (token_hash);

--
-- Name: payment_transactions payment_transactions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payment_transactions
    ADD CONSTRAINT payment_transactions_pkey PRIMARY KEY (id);

--
-- Name: payment_transactions payment_transactions_provider_tx_ref_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payment_transactions
    ADD CONSTRAINT payment_transactions_provider_tx_ref_key UNIQUE (provider_tx_ref);

--
-- Name: persona_sources persona_sources_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.persona_sources
    ADD CONSTRAINT persona_sources_pkey PRIMARY KEY (id);

--
-- Name: personas personas_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.personas
    ADD CONSTRAINT personas_pkey PRIMARY KEY (id);

--
-- Name: plans plans_key_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.plans
    ADD CONSTRAINT plans_key_key UNIQUE (key);

--
-- Name: plans plans_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.plans
    ADD CONSTRAINT plans_pkey PRIMARY KEY (id);

--
-- Name: playbook_versions playbook_versions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.playbook_versions
    ADD CONSTRAINT playbook_versions_pkey PRIMARY KEY (id);

--
-- Name: playbook_versions playbook_versions_playbook_id_version_number_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.playbook_versions
    ADD CONSTRAINT playbook_versions_playbook_id_version_number_key UNIQUE (playbook_id, version_number);

--
-- Name: playbooks playbooks_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.playbooks
    ADD CONSTRAINT playbooks_pkey PRIMARY KEY (id);

--
-- Name: playbooks playbooks_share_token_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.playbooks
    ADD CONSTRAINT playbooks_share_token_key UNIQUE (share_token);

--
-- Name: practice_profiles practice_profiles_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.practice_profiles
    ADD CONSTRAINT practice_profiles_pkey PRIMARY KEY (id);

--
-- Name: practice_profiles practice_profiles_user_id_workspace_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.practice_profiles
    ADD CONSTRAINT practice_profiles_user_id_workspace_id_key UNIQUE (user_id, workspace_id);

--
-- Name: practice_sessions practice_sessions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.practice_sessions
    ADD CONSTRAINT practice_sessions_pkey PRIMARY KEY (id);

--
-- Name: push_receipts_pending push_receipts_pending_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.push_receipts_pending
    ADD CONSTRAINT push_receipts_pending_pkey PRIMARY KEY (ticket_id);

--
-- Name: push_tokens push_tokens_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.push_tokens
    ADD CONSTRAINT push_tokens_pkey PRIMARY KEY (id);

--
-- Name: push_tokens push_tokens_user_id_token_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.push_tokens
    ADD CONSTRAINT push_tokens_user_id_token_key UNIQUE (user_id, token);

--
-- Name: session_context_summaries session_context_summaries_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.session_context_summaries
    ADD CONSTRAINT session_context_summaries_pkey PRIMARY KEY (id);

--
-- Name: session_context_summaries session_context_summaries_session_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.session_context_summaries
    ADD CONSTRAINT session_context_summaries_session_id_key UNIQUE (session_id);

--
-- Name: session_debriefs session_debriefs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.session_debriefs
    ADD CONSTRAINT session_debriefs_pkey PRIMARY KEY (id);

--
-- Name: session_debriefs session_debriefs_session_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.session_debriefs
    ADD CONSTRAINT session_debriefs_session_id_key UNIQUE (session_id);

--
-- Name: session_goals session_goals_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.session_goals
    ADD CONSTRAINT session_goals_pkey PRIMARY KEY (id);

--
-- Name: session_goals session_goals_session_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.session_goals
    ADD CONSTRAINT session_goals_session_id_key UNIQUE (session_id);

--
-- Name: session_message_attachments session_message_attachments_message_id_upload_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.session_message_attachments
    ADD CONSTRAINT session_message_attachments_message_id_upload_id_key UNIQUE (message_id, upload_id);

--
-- Name: session_message_attachments session_message_attachments_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.session_message_attachments
    ADD CONSTRAINT session_message_attachments_pkey PRIMARY KEY (id);

--
-- Name: session_messages session_messages_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.session_messages
    ADD CONSTRAINT session_messages_pkey PRIMARY KEY (id);

--
-- Name: session_messages session_messages_session_id_sequence_index_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.session_messages
    ADD CONSTRAINT session_messages_session_id_sequence_index_key UNIQUE (session_id, sequence_index);

--
-- Name: session_retries session_retries_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.session_retries
    ADD CONSTRAINT session_retries_pkey PRIMARY KEY (id);

--
-- Name: session_retries session_retries_retry_session_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.session_retries
    ADD CONSTRAINT session_retries_retry_session_id_key UNIQUE (retry_session_id);

--
-- Name: session_skill_scores session_skill_scores_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.session_skill_scores
    ADD CONSTRAINT session_skill_scores_pkey PRIMARY KEY (id);

--
-- Name: session_skill_scores session_skill_scores_session_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.session_skill_scores
    ADD CONSTRAINT session_skill_scores_session_id_key UNIQUE (session_id);

--
-- Name: session_state_snapshots session_state_snapshots_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.session_state_snapshots
    ADD CONSTRAINT session_state_snapshots_pkey PRIMARY KEY (id);

--
-- Name: subscriptions subscriptions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.subscriptions
    ADD CONSTRAINT subscriptions_pkey PRIMARY KEY (id);

--
-- Name: system_config system_config_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.system_config
    ADD CONSTRAINT system_config_pkey PRIMARY KEY (key);

--
-- Name: uploads uploads_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.uploads
    ADD CONSTRAINT uploads_pkey PRIMARY KEY (id);

--
-- Name: user_skill_trend user_skill_trend_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_skill_trend
    ADD CONSTRAINT user_skill_trend_pkey PRIMARY KEY (id);

--
-- Name: users users_email_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_email_key UNIQUE (email);

--
-- Name: users users_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_pkey PRIMARY KEY (id);

--
-- Name: webhook_events webhook_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.webhook_events
    ADD CONSTRAINT webhook_events_pkey PRIMARY KEY (id);

--
-- Name: webhook_events webhook_events_provider_provider_event_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.webhook_events
    ADD CONSTRAINT webhook_events_provider_provider_event_id_key UNIQUE (provider, provider_event_id);

--
-- Name: webhook_signature_failures webhook_signature_failures_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.webhook_signature_failures
    ADD CONSTRAINT webhook_signature_failures_pkey PRIMARY KEY (id);

--
-- Name: workspace_invites workspace_invites_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspace_invites
    ADD CONSTRAINT workspace_invites_pkey PRIMARY KEY (id);

--
-- Name: workspace_invites workspace_invites_token_hash_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspace_invites
    ADD CONSTRAINT workspace_invites_token_hash_key UNIQUE (token_hash);

--
-- Name: workspace_members workspace_members_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspace_members
    ADD CONSTRAINT workspace_members_pkey PRIMARY KEY (id);

--
-- Name: workspace_members workspace_members_workspace_id_user_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspace_members
    ADD CONSTRAINT workspace_members_workspace_id_user_id_key UNIQUE (workspace_id, user_id);

--
-- Name: workspaces workspaces_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspaces
    ADD CONSTRAINT workspaces_pkey PRIMARY KEY (id);

--
-- Name: ai_scoring_evaluations_flagged_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ai_scoring_evaluations_flagged_idx ON public.ai_scoring_evaluations USING btree (flagged_for_review) WHERE (flagged_for_review = true);

--
-- Name: ai_scoring_evaluations_sampled_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ai_scoring_evaluations_sampled_idx ON public.ai_scoring_evaluations USING btree (sampled_for_human_review) WHERE (sampled_for_human_review = true);

--
-- Name: ai_scoring_evaluations_session_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ai_scoring_evaluations_session_idx ON public.ai_scoring_evaluations USING btree (session_id);

--
-- Name: ai_usage_log_workspace_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ai_usage_log_workspace_idx ON public.ai_usage_log USING btree (workspace_id, created_at DESC);

--
-- Name: analytics_events_name_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX analytics_events_name_idx ON public.analytics_events USING btree (event_name, occurred_at DESC);

--
-- Name: analytics_events_workspace_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX analytics_events_workspace_idx ON public.analytics_events USING btree (workspace_id, occurred_at DESC);

--
-- Name: audit_log_actor_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX audit_log_actor_idx ON public.audit_log USING btree (actor_user_id, created_at DESC);

--
-- Name: audit_log_workspace_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX audit_log_workspace_idx ON public.audit_log USING btree (workspace_id, created_at DESC);

--
-- Name: badges_user_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX badges_user_idx ON public.badges USING btree (user_id);

--
-- Name: curriculum_plans_one_active_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX curriculum_plans_one_active_uq ON public.curriculum_plans USING btree (user_id, workspace_id) WHERE (status = 'active'::text);

--
-- Name: demo_sessions_expires_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX demo_sessions_expires_idx ON public.demo_sessions USING btree (expires_at);

--
-- Name: email_verification_tokens_user_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX email_verification_tokens_user_idx ON public.email_verification_tokens USING btree (user_id);

--
-- Name: idx_payment_transactions_subscription_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_payment_transactions_subscription_created ON public.payment_transactions USING btree (subscription_id, created_at DESC);

--
-- Name: notifications_log_dedupe_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX notifications_log_dedupe_uq ON public.notifications_log USING btree (user_id, dedupe_key) WHERE (dedupe_key IS NOT NULL);

--
-- Name: notifications_log_user_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX notifications_log_user_idx ON public.notifications_log USING btree (user_id, created_at DESC, id DESC);

--
-- Name: payment_transactions_workspace_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX payment_transactions_workspace_idx ON public.payment_transactions USING btree (workspace_id, created_at DESC);

--
-- Name: persona_sources_persona_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX persona_sources_persona_idx ON public.persona_sources USING btree (persona_id);

--
-- Name: personas_search_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX personas_search_idx ON public.personas USING gin (search_vector);

--
-- Name: personas_workspace_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX personas_workspace_idx ON public.personas USING btree (workspace_id);

--
-- Name: playbooks_workspace_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX playbooks_workspace_idx ON public.playbooks USING btree (workspace_id);

--
-- Name: practice_sessions_active_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX practice_sessions_active_idx ON public.practice_sessions USING btree (archived_at) WHERE (archived_at IS NULL);

--
-- Name: practice_sessions_search_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX practice_sessions_search_idx ON public.practice_sessions USING gin (search_vector);

--
-- Name: practice_sessions_user_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX practice_sessions_user_created_idx ON public.practice_sessions USING btree (user_id, created_at DESC, id DESC);

--
-- Name: practice_sessions_workspace_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX practice_sessions_workspace_idx ON public.practice_sessions USING btree (workspace_id);

--
-- Name: push_receipts_pending_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX push_receipts_pending_created_idx ON public.push_receipts_pending USING btree (created_at);

--
-- Name: push_tokens_token_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX push_tokens_token_uq ON public.push_tokens USING btree (token);

--
-- Name: session_message_attachments_upload_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX session_message_attachments_upload_idx ON public.session_message_attachments USING btree (upload_id);

--
-- Name: session_messages_client_message_id_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX session_messages_client_message_id_key ON public.session_messages USING btree (session_id, client_message_id) WHERE (client_message_id IS NOT NULL);

--
-- Name: session_messages_search_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX session_messages_search_idx ON public.session_messages USING gin (search_vector);

--
-- Name: session_messages_session_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX session_messages_session_idx ON public.session_messages USING btree (session_id, sequence_index);

--
-- Name: session_state_snapshots_session_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX session_state_snapshots_session_idx ON public.session_state_snapshots USING btree (session_id, sequence_index);

--
-- Name: subscriptions_dunning_due_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX subscriptions_dunning_due_idx ON public.subscriptions USING btree (next_dunning_at) WHERE (status = 'past_due'::public.subscription_status);

--
-- Name: subscriptions_workspace_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX subscriptions_workspace_idx ON public.subscriptions USING btree (workspace_id, created_at DESC);

--
-- Name: uploads_status_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX uploads_status_idx ON public.uploads USING btree (status);

--
-- Name: uploads_workspace_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX uploads_workspace_idx ON public.uploads USING btree (workspace_id);

--
-- Name: uq_subscriptions_one_active_per_workspace; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX uq_subscriptions_one_active_per_workspace ON public.subscriptions USING btree (workspace_id) WHERE (status = 'active'::public.subscription_status);

--
-- Name: uq_subscriptions_pending_tx_ref; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX uq_subscriptions_pending_tx_ref ON public.subscriptions USING btree (pending_tx_ref) WHERE (pending_tx_ref IS NOT NULL);

--
-- Name: user_skill_trend_day_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX user_skill_trend_day_uq ON public.user_skill_trend USING btree (user_id, workspace_id, period_day);

--
-- Name: user_skill_trend_user_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX user_skill_trend_user_idx ON public.user_skill_trend USING btree (user_id, workspace_id, period_start DESC);

--
-- Name: users_deleted_at_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX users_deleted_at_idx ON public.users USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);

--
-- Name: webhook_events_processed_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX webhook_events_processed_idx ON public.webhook_events USING btree (processed) WHERE (processed = false);

--
-- Name: webhook_events_unprocessed_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX webhook_events_unprocessed_idx ON public.webhook_events USING btree (received_at) WHERE ((processed = false) AND (dead_lettered_at IS NULL));

--
-- Name: webhook_signature_failures_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX webhook_signature_failures_created_idx ON public.webhook_signature_failures USING btree (created_at DESC);

--
-- Name: workspace_invites_workspace_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX workspace_invites_workspace_idx ON public.workspace_invites USING btree (workspace_id);

--
-- Name: workspace_members_user_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX workspace_members_user_idx ON public.workspace_members USING btree (user_id);

--
-- Name: workspace_members_workspace_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX workspace_members_workspace_idx ON public.workspace_members USING btree (workspace_id);

--
-- Name: personas personas_set_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER personas_set_updated_at BEFORE UPDATE ON public.personas FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

--
-- Name: playbooks playbooks_set_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER playbooks_set_updated_at BEFORE UPDATE ON public.playbooks FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

--
-- Name: practice_profiles practice_profiles_set_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER practice_profiles_set_updated_at BEFORE UPDATE ON public.practice_profiles FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

--
-- Name: practice_sessions practice_sessions_set_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER practice_sessions_set_updated_at BEFORE UPDATE ON public.practice_sessions FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

--
-- Name: uploads uploads_set_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER uploads_set_updated_at BEFORE UPDATE ON public.uploads FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

--
-- Name: user_skill_trend user_skill_trend_set_day; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER user_skill_trend_set_day BEFORE INSERT ON public.user_skill_trend FOR EACH ROW EXECUTE FUNCTION public.user_skill_trend_set_day();

--
-- Name: users users_set_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER users_set_updated_at BEFORE UPDATE ON public.users FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

--
-- Name: workspaces workspaces_set_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER workspaces_set_updated_at BEFORE UPDATE ON public.workspaces FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

--
-- Name: ai_scoring_evaluations ai_scoring_evaluations_message_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ai_scoring_evaluations
    ADD CONSTRAINT ai_scoring_evaluations_message_id_fkey FOREIGN KEY (message_id) REFERENCES public.session_messages(id) ON DELETE SET NULL;

--
-- Name: ai_scoring_evaluations ai_scoring_evaluations_session_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ai_scoring_evaluations
    ADD CONSTRAINT ai_scoring_evaluations_session_id_fkey FOREIGN KEY (session_id) REFERENCES public.practice_sessions(id) ON DELETE CASCADE;

--
-- Name: ai_usage_log ai_usage_log_workspace_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ai_usage_log
    ADD CONSTRAINT ai_usage_log_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES public.workspaces(id) ON DELETE CASCADE;

--
-- Name: analytics_events analytics_events_session_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.analytics_events
    ADD CONSTRAINT analytics_events_session_id_fkey FOREIGN KEY (session_id) REFERENCES public.practice_sessions(id) ON DELETE SET NULL;

--
-- Name: analytics_events analytics_events_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.analytics_events
    ADD CONSTRAINT analytics_events_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE SET NULL;

--
-- Name: analytics_events analytics_events_workspace_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.analytics_events
    ADD CONSTRAINT analytics_events_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES public.workspaces(id) ON DELETE SET NULL;

--
-- Name: audit_log audit_log_actor_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.audit_log
    ADD CONSTRAINT audit_log_actor_user_id_fkey FOREIGN KEY (actor_user_id) REFERENCES public.users(id) ON DELETE SET NULL;

--
-- Name: audit_log audit_log_workspace_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.audit_log
    ADD CONSTRAINT audit_log_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES public.workspaces(id) ON DELETE SET NULL;

--
-- Name: badges badges_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.badges
    ADD CONSTRAINT badges_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

--
-- Name: badges badges_workspace_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.badges
    ADD CONSTRAINT badges_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES public.workspaces(id) ON DELETE SET NULL;

--
-- Name: curriculum_plans curriculum_plans_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.curriculum_plans
    ADD CONSTRAINT curriculum_plans_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

--
-- Name: curriculum_plans curriculum_plans_workspace_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.curriculum_plans
    ADD CONSTRAINT curriculum_plans_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES public.workspaces(id) ON DELETE CASCADE;

--
-- Name: demo_sessions demo_sessions_converted_to_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.demo_sessions
    ADD CONSTRAINT demo_sessions_converted_to_user_id_fkey FOREIGN KEY (converted_to_user_id) REFERENCES public.users(id) ON DELETE SET NULL;

--
-- Name: email_verification_tokens email_verification_tokens_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.email_verification_tokens
    ADD CONSTRAINT email_verification_tokens_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

--
-- Name: notification_preferences notification_preferences_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.notification_preferences
    ADD CONSTRAINT notification_preferences_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

--
-- Name: notifications_log notifications_log_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.notifications_log
    ADD CONSTRAINT notifications_log_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

--
-- Name: password_reset_tokens password_reset_tokens_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.password_reset_tokens
    ADD CONSTRAINT password_reset_tokens_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

--
-- Name: payment_transactions payment_transactions_subscription_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payment_transactions
    ADD CONSTRAINT payment_transactions_subscription_id_fkey FOREIGN KEY (subscription_id) REFERENCES public.subscriptions(id) ON DELETE SET NULL;

--
-- Name: payment_transactions payment_transactions_workspace_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payment_transactions
    ADD CONSTRAINT payment_transactions_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES public.workspaces(id) ON DELETE CASCADE;

--
-- Name: persona_sources persona_sources_persona_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.persona_sources
    ADD CONSTRAINT persona_sources_persona_id_fkey FOREIGN KEY (persona_id) REFERENCES public.personas(id) ON DELETE CASCADE;

--
-- Name: personas personas_created_by_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.personas
    ADD CONSTRAINT personas_created_by_user_id_fkey FOREIGN KEY (created_by_user_id) REFERENCES public.users(id) ON DELETE SET NULL;

--
-- Name: personas personas_workspace_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.personas
    ADD CONSTRAINT personas_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES public.workspaces(id) ON DELETE CASCADE;

--
-- Name: playbook_versions playbook_versions_playbook_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.playbook_versions
    ADD CONSTRAINT playbook_versions_playbook_id_fkey FOREIGN KEY (playbook_id) REFERENCES public.playbooks(id) ON DELETE CASCADE;

--
-- Name: playbooks playbooks_created_by_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.playbooks
    ADD CONSTRAINT playbooks_created_by_user_id_fkey FOREIGN KEY (created_by_user_id) REFERENCES public.users(id) ON DELETE SET NULL;

--
-- Name: playbooks playbooks_current_version_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.playbooks
    ADD CONSTRAINT playbooks_current_version_id_fkey FOREIGN KEY (current_version_id) REFERENCES public.playbook_versions(id) ON DELETE SET NULL;

--
-- Name: playbooks playbooks_persona_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.playbooks
    ADD CONSTRAINT playbooks_persona_id_fkey FOREIGN KEY (persona_id) REFERENCES public.personas(id) ON DELETE SET NULL;

--
-- Name: playbooks playbooks_source_session_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.playbooks
    ADD CONSTRAINT playbooks_source_session_id_fkey FOREIGN KEY (source_session_id) REFERENCES public.practice_sessions(id) ON DELETE SET NULL;

--
-- Name: playbooks playbooks_workspace_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.playbooks
    ADD CONSTRAINT playbooks_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES public.workspaces(id) ON DELETE CASCADE;

--
-- Name: practice_profiles practice_profiles_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.practice_profiles
    ADD CONSTRAINT practice_profiles_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

--
-- Name: practice_profiles practice_profiles_workspace_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.practice_profiles
    ADD CONSTRAINT practice_profiles_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES public.workspaces(id) ON DELETE CASCADE;

--
-- Name: practice_sessions practice_sessions_persona_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.practice_sessions
    ADD CONSTRAINT practice_sessions_persona_id_fkey FOREIGN KEY (persona_id) REFERENCES public.personas(id) ON DELETE SET NULL;

--
-- Name: practice_sessions practice_sessions_retry_of_session_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.practice_sessions
    ADD CONSTRAINT practice_sessions_retry_of_session_id_fkey FOREIGN KEY (retry_of_session_id) REFERENCES public.practice_sessions(id) ON DELETE SET NULL;

--
-- Name: practice_sessions practice_sessions_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.practice_sessions
    ADD CONSTRAINT practice_sessions_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

--
-- Name: practice_sessions practice_sessions_workspace_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.practice_sessions
    ADD CONSTRAINT practice_sessions_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES public.workspaces(id) ON DELETE CASCADE;

--
-- Name: push_tokens push_tokens_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.push_tokens
    ADD CONSTRAINT push_tokens_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

--
-- Name: session_context_summaries session_context_summaries_session_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.session_context_summaries
    ADD CONSTRAINT session_context_summaries_session_id_fkey FOREIGN KEY (session_id) REFERENCES public.practice_sessions(id) ON DELETE CASCADE;

--
-- Name: session_debriefs session_debriefs_session_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.session_debriefs
    ADD CONSTRAINT session_debriefs_session_id_fkey FOREIGN KEY (session_id) REFERENCES public.practice_sessions(id) ON DELETE CASCADE;

--
-- Name: session_goals session_goals_session_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.session_goals
    ADD CONSTRAINT session_goals_session_id_fkey FOREIGN KEY (session_id) REFERENCES public.practice_sessions(id) ON DELETE CASCADE;

--
-- Name: session_message_attachments session_message_attachments_message_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.session_message_attachments
    ADD CONSTRAINT session_message_attachments_message_id_fkey FOREIGN KEY (message_id) REFERENCES public.session_messages(id) ON DELETE CASCADE;

--
-- Name: session_message_attachments session_message_attachments_upload_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.session_message_attachments
    ADD CONSTRAINT session_message_attachments_upload_id_fkey FOREIGN KEY (upload_id) REFERENCES public.uploads(id) ON DELETE CASCADE;

--
-- Name: session_messages session_messages_session_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.session_messages
    ADD CONSTRAINT session_messages_session_id_fkey FOREIGN KEY (session_id) REFERENCES public.practice_sessions(id) ON DELETE CASCADE;

--
-- Name: session_retries session_retries_original_session_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.session_retries
    ADD CONSTRAINT session_retries_original_session_id_fkey FOREIGN KEY (original_session_id) REFERENCES public.practice_sessions(id) ON DELETE CASCADE;

--
-- Name: session_retries session_retries_retry_session_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.session_retries
    ADD CONSTRAINT session_retries_retry_session_id_fkey FOREIGN KEY (retry_session_id) REFERENCES public.practice_sessions(id) ON DELETE CASCADE;

--
-- Name: session_skill_scores session_skill_scores_session_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.session_skill_scores
    ADD CONSTRAINT session_skill_scores_session_id_fkey FOREIGN KEY (session_id) REFERENCES public.practice_sessions(id) ON DELETE CASCADE;

--
-- Name: session_state_snapshots session_state_snapshots_message_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.session_state_snapshots
    ADD CONSTRAINT session_state_snapshots_message_id_fkey FOREIGN KEY (message_id) REFERENCES public.session_messages(id) ON DELETE SET NULL;

--
-- Name: session_state_snapshots session_state_snapshots_session_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.session_state_snapshots
    ADD CONSTRAINT session_state_snapshots_session_id_fkey FOREIGN KEY (session_id) REFERENCES public.practice_sessions(id) ON DELETE CASCADE;

--
-- Name: subscriptions subscriptions_pending_plan_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.subscriptions
    ADD CONSTRAINT subscriptions_pending_plan_id_fkey FOREIGN KEY (pending_plan_id) REFERENCES public.plans(id) ON DELETE SET NULL;

--
-- Name: subscriptions subscriptions_plan_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.subscriptions
    ADD CONSTRAINT subscriptions_plan_id_fkey FOREIGN KEY (plan_id) REFERENCES public.plans(id);

--
-- Name: subscriptions subscriptions_workspace_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.subscriptions
    ADD CONSTRAINT subscriptions_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES public.workspaces(id) ON DELETE CASCADE;

--
-- Name: system_config system_config_updated_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.system_config
    ADD CONSTRAINT system_config_updated_by_fkey FOREIGN KEY (updated_by) REFERENCES public.users(id) ON DELETE SET NULL;

--
-- Name: uploads uploads_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.uploads
    ADD CONSTRAINT uploads_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

--
-- Name: uploads uploads_workspace_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.uploads
    ADD CONSTRAINT uploads_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES public.workspaces(id) ON DELETE CASCADE;

--
-- Name: user_skill_trend user_skill_trend_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_skill_trend
    ADD CONSTRAINT user_skill_trend_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

--
-- Name: user_skill_trend user_skill_trend_workspace_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_skill_trend
    ADD CONSTRAINT user_skill_trend_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES public.workspaces(id) ON DELETE CASCADE;

--
-- Name: users users_current_workspace_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_current_workspace_id_fkey FOREIGN KEY (current_workspace_id) REFERENCES public.workspaces(id) ON DELETE SET NULL;

--
-- Name: users users_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_id_fkey FOREIGN KEY (id) REFERENCES auth.users(id) ON DELETE CASCADE;

--
-- Name: workspace_invites workspace_invites_invited_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspace_invites
    ADD CONSTRAINT workspace_invites_invited_by_fkey FOREIGN KEY (invited_by) REFERENCES public.users(id);

--
-- Name: workspace_invites workspace_invites_workspace_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspace_invites
    ADD CONSTRAINT workspace_invites_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES public.workspaces(id) ON DELETE CASCADE;

--
-- Name: workspace_members workspace_members_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspace_members
    ADD CONSTRAINT workspace_members_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

--
-- Name: workspace_members workspace_members_workspace_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspace_members
    ADD CONSTRAINT workspace_members_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES public.workspaces(id) ON DELETE CASCADE;

--
-- Name: workspaces workspaces_owner_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspaces
    ADD CONSTRAINT workspaces_owner_fk FOREIGN KEY (owner_user_id) REFERENCES public.users(id) ON DELETE RESTRICT;

--
-- Name: ai_scoring_evaluations; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.ai_scoring_evaluations ENABLE ROW LEVEL SECURITY;

--
-- Name: ai_scoring_evaluations ai_scoring_evaluations_owner_only; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY ai_scoring_evaluations_owner_only ON public.ai_scoring_evaluations FOR SELECT USING ((EXISTS ( SELECT 1
   FROM public.practice_sessions s
  WHERE ((s.id = ai_scoring_evaluations.session_id) AND (s.user_id = auth.uid())))));

--
-- Name: personas; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.personas ENABLE ROW LEVEL SECURITY;

--
-- Name: personas personas_workspace_members; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY personas_workspace_members ON public.personas FOR SELECT USING ((EXISTS ( SELECT 1
   FROM public.workspace_members m
  WHERE ((m.workspace_id = personas.workspace_id) AND (m.user_id = auth.uid()) AND (m.status = 'active'::public.workspace_member_status)))));

--
-- Name: playbooks; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.playbooks ENABLE ROW LEVEL SECURITY;

--
-- Name: playbooks playbooks_workspace_members; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY playbooks_workspace_members ON public.playbooks FOR SELECT USING ((EXISTS ( SELECT 1
   FROM public.workspace_members m
  WHERE ((m.workspace_id = playbooks.workspace_id) AND (m.user_id = auth.uid()) AND (m.status = 'active'::public.workspace_member_status)))));

--
-- Name: practice_sessions; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.practice_sessions ENABLE ROW LEVEL SECURITY;

--
-- Name: practice_sessions practice_sessions_owner_only; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY practice_sessions_owner_only ON public.practice_sessions FOR SELECT USING ((user_id = auth.uid()));

--
-- Name: practice_sessions practice_sessions_owner_write; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY practice_sessions_owner_write ON public.practice_sessions USING ((user_id = auth.uid())) WITH CHECK ((user_id = auth.uid()));

--
-- Name: push_receipts_pending; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.push_receipts_pending ENABLE ROW LEVEL SECURITY;

--
-- Name: session_debriefs; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.session_debriefs ENABLE ROW LEVEL SECURITY;

--
-- Name: session_debriefs session_debriefs_owner_only; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY session_debriefs_owner_only ON public.session_debriefs FOR SELECT USING ((EXISTS ( SELECT 1
   FROM public.practice_sessions s
  WHERE ((s.id = session_debriefs.session_id) AND (s.user_id = auth.uid())))));

--
-- Name: session_messages; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.session_messages ENABLE ROW LEVEL SECURITY;

--
-- Name: session_messages session_messages_owner_only; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY session_messages_owner_only ON public.session_messages FOR SELECT USING ((EXISTS ( SELECT 1
   FROM public.practice_sessions s
  WHERE ((s.id = session_messages.session_id) AND (s.user_id = auth.uid())))));

--
-- Name: session_state_snapshots; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.session_state_snapshots ENABLE ROW LEVEL SECURITY;

--
-- Name: session_state_snapshots session_state_snapshots_owner_only; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY session_state_snapshots_owner_only ON public.session_state_snapshots FOR SELECT USING ((EXISTS ( SELECT 1
   FROM public.practice_sessions s
  WHERE ((s.id = session_state_snapshots.session_id) AND (s.user_id = auth.uid())))));

--
-- Name: workspace_members; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.workspace_members ENABLE ROW LEVEL SECURITY;

--
-- Name: workspace_members workspace_members_self_workspace; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY workspace_members_self_workspace ON public.workspace_members FOR SELECT USING (public.is_active_workspace_member(workspace_id));

--
-- PostgreSQL database dump complete
--
