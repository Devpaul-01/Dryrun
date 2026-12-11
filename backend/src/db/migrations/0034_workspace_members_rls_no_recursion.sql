-- The workspace_members SELECT policy from 0007 checked membership by querying
-- workspace_members itself. Under RLS that subquery re-applies the same policy,
-- so Postgres aborts every such read with
--   ERROR: infinite recursion detected in policy for relation "workspace_members"
-- The same error surfaced through every policy that joins workspace_members
-- (personas, playbooks, realtime persona channels), because each of those
-- subqueries also runs under the workspace_members policy.
--
-- Fix: do the membership check in a SECURITY DEFINER function. It runs as the
-- function owner, so its own read of workspace_members does not re-enter RLS.
-- The function only answers "is the CURRENT user (auth.uid()) an active member
-- of this workspace", so it reveals nothing beyond the caller's own membership.
create or replace function is_active_workspace_member(p_workspace_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (
    select 1
      from public.workspace_members m
     where m.workspace_id = p_workspace_id
       and m.user_id = auth.uid()
       and m.status = 'active'
  );
$$;

drop policy if exists workspace_members_self_workspace on workspace_members;

create policy workspace_members_self_workspace on workspace_members
  for select using (is_active_workspace_member(workspace_id));
