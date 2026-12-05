-- BL-09: refunds are a three-step state machine on ONE named payment, and each DB step is atomic.
--   claim_refund    successful -> refunding (row-locked), so a second call is rejected while one is in flight
--                   or after it completed; returns what the provider call needs
--   complete_refund refunding -> refunded + subscription canceled + audit row, one transaction
--   release_refund  refunding -> successful, only when the provider definitively refused the refund
-- An unknown provider outcome (timeout) leaves the row 'refunding': no second refund can be started until
-- a human reconciles it with the provider.
create or replace function claim_refund(p_payment_id uuid, p_subscription_id uuid)
returns jsonb
language plpgsql
as $$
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

create or replace function complete_refund(p_payment_id uuid, p_subscription_id uuid, p_actor uuid)
returns void
language plpgsql
as $$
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

create or replace function release_refund(p_payment_id uuid)
returns void
language plpgsql
as $$
begin
  update payment_transactions set status = 'successful' where id = p_payment_id and status = 'refunding';
end;
$$;
