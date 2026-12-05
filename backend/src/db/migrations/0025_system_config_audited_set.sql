-- AW-12: system_config changes are written together with an audit_log row (key, old value, new value,
-- actor) in one transaction, so there is always a history of who flipped a flag and when.
create or replace function set_system_config(p_key text, p_value jsonb, p_actor uuid)
returns jsonb
language plpgsql
as $$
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
