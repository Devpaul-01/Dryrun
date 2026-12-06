-- JC-04 (follow-up): superseding the old plan and inserting the new one is a single atomic step, so two
-- concurrent recomputes cannot leave two 'active' plans and a failed insert cannot leave the user with none.
create or replace function replace_curriculum_plan(
  p_user_id uuid,
  p_workspace_id uuid,
  p_weakness text,
  p_sessions jsonb,
  p_expires_at timestamptz
)
returns uuid
language plpgsql
as $$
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

-- At most one active plan per user and workspace, enforced by the database.
update curriculum_plans c set status = 'superseded'
 where status = 'active'
   and exists (
     select 1 from curriculum_plans n
      where n.user_id = c.user_id and n.workspace_id = c.workspace_id and n.status = 'active'
        and (n.created_at, n.id) > (c.created_at, c.id)
   );
create unique index if not exists curriculum_plans_one_active_uq on curriculum_plans (user_id, workspace_id) where status = 'active';
