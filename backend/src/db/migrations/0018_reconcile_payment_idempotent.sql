-- =============================================================================
-- 0018: make reconcile_successful_payment() idempotent and retire stale rows
-- =============================================================================
-- Audit findings BL-06 and BL-02.
--
-- BL-06: the function inserted into payment_transactions unconditionally, so
-- replaying a payment that was already recorded (a webhook retry after the
-- "processed" flag update was lost, or the status endpoint racing the webhook)
-- failed with 23505 on provider_tx_ref and every retry dead-lettered even
-- though the money had been recorded correctly. The payment insert now uses
-- ON CONFLICT (provider_tx_ref) DO NOTHING and, when the payment already
-- exists, returns the existing payment id without touching the subscription
-- (the first successful call already applied it).
--
-- BL-02: when a past_due workspace checks out again to recover, activating
-- the new subscription must not leave its old past_due row behind (the
-- renewal job would keep dunning and charging it). Activation now cancels the
-- workspace's other past_due rows in the same transaction.
--
-- The signature is unchanged, so every existing caller keeps working.
-- =============================================================================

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
  p_audit_metadata jsonb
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
    pending_tx_ref = case when p_clear_pending_tx_ref then null else pending_tx_ref end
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
