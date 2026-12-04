-- =============================================================================
-- 0024: atomic signup provisioning, invite acceptance, ownership transfer, team progress
-- =============================================================================
-- Audit findings AW-05, AW-06, AW-07.
-- =============================================================================

-- AW-05: profile + workspace + membership in one transaction. The advisory lock makes the
-- "already provisioned?" check race-free, so concurrent callers cannot create orphan workspaces.
create or replace function provision_user_workspace(p_user_id uuid, p_email text, p_display_name text)
returns boolean
language plpgsql
as $$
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

-- AW-06: only the invited address may accept, and the whole accept is one transaction.
create or replace function accept_workspace_invite(p_token_hash text, p_user_id uuid, p_user_email text)
returns table (workspace_id uuid, already_member boolean)
language plpgsql
as $$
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

-- AW-07: ownership transfer in one transaction, with the audit row.
create or replace function transfer_workspace_ownership(p_workspace_id uuid, p_new_owner uuid, p_current_owner uuid)
returns void
language plpgsql
as $$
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

-- AW-07: team progress over EVERY active member's most recent trend row (no 50-row cap).
create or replace function workspace_team_progress(p_workspace_id uuid)
returns table (team_average numeric, member_count integer)
language sql
stable
as $$
  with latest as (
    select distinct on (t.user_id) t.user_id, t.composite_avg
      from user_skill_trend t
      join users u on u.id = t.user_id and u.deleted_at is null
     where t.workspace_id = p_workspace_id
     order by t.user_id, t.period_start desc
  )
  select avg(composite_avg)::numeric, count(*)::integer from latest;
$$;
