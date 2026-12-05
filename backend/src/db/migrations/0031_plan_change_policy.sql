-- BL-13: plan changes have a policy.
--   upgrade   -> prorated difference is charged to the saved card FIRST; the plan switches in the same
--                transaction that records that payment (reconcile_successful_payment with p_new_plan_id)
--   downgrade -> recorded in pending_plan_id and applied by the renewal that charges the lower price, so a
--                customer cannot upgrade, use the higher tier, and downgrade for the same period
alter table subscriptions add column if not exists pending_plan_id uuid references plans(id) on delete set null;

drop function if exists reconcile_successful_payment(uuid, uuid, text, numeric, text, text, text, jsonb, subscription_status, timestamptz, timestamptz, boolean, text, uuid, jsonb);

create or replace function reconcile_successful_payment(
  p_subscription_id uuid,
  p_workspace_id uuid,
  p_provider_tx_ref text,
  p_amount numeric,
  p_currency text,
  p_card_token text,
  p_provider_tx_id text,
  p_raw_payload jsonb,
  p_new_status subscription_status,
  p_new_period_start timestamptz,
  p_new_period_end timestamptz,
  p_clear_pending_tx_ref boolean,
  p_audit_action text,
  p_audit_actor_user_id uuid,
  p_audit_metadata jsonb,
  p_new_plan_id uuid default null
)
returns uuid
language plpgsql
as $$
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
