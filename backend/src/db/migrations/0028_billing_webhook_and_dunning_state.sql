-- BL-03 / BL-04: webhook events carry their processing state so a sweeper can re-drive stuck ones and
-- give up (loudly) on hopeless ones instead of looping forever.
alter table webhook_events
  add column if not exists attempts int not null default 0,
  add column if not exists last_error text,
  add column if not exists last_enqueued_at timestamptz,
  add column if not exists dead_lettered_at timestamptz;
create index if not exists webhook_events_unprocessed_idx
  on webhook_events (received_at) where processed = false and dead_lettered_at is null;

-- BL-05: dunning state lives on the subscription, written in the same statement that marks it past_due,
-- so a crash between "mark past_due" and "enqueue the next attempt" can be detected and repaired.
alter table subscriptions
  add column if not exists dunning_attempt int not null default 0,
  add column if not exists dunning_started_at timestamptz,
  add column if not exists next_dunning_at timestamptz;
create index if not exists subscriptions_dunning_due_idx
  on subscriptions (next_dunning_at) where status = 'past_due';
