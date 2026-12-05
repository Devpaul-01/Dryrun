-- JC-03: user_skill_trend — one row per user/workspace/UTC day (upsert), computed in SQL, pruned.
alter table user_skill_trend add column if not exists period_day date;
update user_skill_trend set period_day = (period_end at time zone 'utc')::date where period_day is null;
delete from user_skill_trend t
 using user_skill_trend k
 where t.user_id = k.user_id and t.workspace_id = k.workspace_id and t.period_day = k.period_day
   and (t.created_at, t.id) < (k.created_at, k.id);
alter table user_skill_trend alter column period_day set not null;
create or replace function user_skill_trend_set_day() returns trigger language plpgsql as $$
begin
  new.period_day := coalesce(new.period_day, (new.period_end at time zone 'utc')::date);
  return new;
end;
$$;
drop trigger if exists user_skill_trend_set_day on user_skill_trend;
create trigger user_skill_trend_set_day before insert on user_skill_trend for each row execute function user_skill_trend_set_day();
create unique index if not exists user_skill_trend_day_uq on user_skill_trend (user_id, workspace_id, period_day);

create or replace function recompute_user_skill_trend(p_user_id uuid, p_workspace_id uuid, p_keep_days integer default 400)
returns numeric
language plpgsql
as $$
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

-- JC-03: goal achievement rate computed by the database, with no row cap.
create or replace function goal_achievement_rates(p_user_id uuid, p_workspace_id uuid)
returns table (goal_type text, total integer, achieved integer)
language sql
stable
as $$
  select g.goal_type::text, count(*)::integer, count(*) filter (where g.goal_achieved is true)::integer
    from session_goals g
    join practice_sessions s on s.id = g.session_id
   where s.user_id = p_user_id and s.workspace_id = p_workspace_id
   group by g.goal_type
   order by g.goal_type;
$$;

-- JC-07: notifications are idempotent per (user, dedupe_key) and record delivery.
alter table notifications_log add column if not exists dedupe_key text;
alter table notifications_log add column if not exists delivered_at timestamptz;
alter table notifications_log add column if not exists delivery_error text;
create unique index if not exists notifications_log_dedupe_uq on notifications_log (user_id, dedupe_key) where dedupe_key is not null;

-- JC-07: a push token (one device install) belongs to exactly one user — the latest registrant.
delete from push_tokens a using push_tokens b
 where a.token = b.token and (a.updated_at, a.id) < (b.updated_at, b.id);
create unique index if not exists push_tokens_token_uq on push_tokens (token);

-- JC-07: Expo push tickets awaiting their delivery receipts (checked >= 15 min later).
create table if not exists push_receipts_pending (
  ticket_id text primary key,
  token text not null,
  created_at timestamptz not null default now()
);
create index if not exists push_receipts_pending_created_idx on push_receipts_pending (created_at);
alter table push_receipts_pending enable row level security;

-- JC-07 / JC-08: batched retention deletes (bounded work per call; the worker loops).
create or replace function purge_notifications_log(p_before timestamptz, p_limit integer default 5000)
returns integer
language plpgsql
as $$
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

-- Raw model input/output is personal-data-adjacent: ordinary rows go after p_before; rows flagged for
-- human review are kept longer (p_flagged_before) so reviewers still have the evidence.
create or replace function purge_ai_scoring_evaluations(p_before timestamptz, p_flagged_before timestamptz, p_limit integer default 5000)
returns integer
language plpgsql
as $$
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
