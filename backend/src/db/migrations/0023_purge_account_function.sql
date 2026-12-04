-- =============================================================================
-- 0023: transactional account purge
-- =============================================================================
-- Audit finding AW-01. The purge worker deleted `users` first (blocked by
-- workspaces_owner_fk ON DELETE RESTRICT for every workspace owner, and by
-- workspace_invites.invited_by for anyone who ever sent an invite), ignored the
-- error, then removed the workspaces, so every purge needed two daily runs and
-- some never completed. purge_account() does the whole database side in ONE
-- transaction in the order the constraints require.
-- =============================================================================

-- A purged admin must not block their own deletion through the audit trail of config edits.
alter table system_config drop constraint if exists system_config_updated_by_fkey;
alter table system_config
  add constraint system_config_updated_by_fkey
  foreign key (updated_by) references users(id) on delete set null;

create or replace function purge_account(p_user_id uuid)
returns void
language plpgsql
as $$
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
