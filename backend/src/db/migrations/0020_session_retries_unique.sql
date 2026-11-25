-- =============================================================================
-- 0020: one session_retries row per retry session
-- =============================================================================
-- Audit finding JC-01. scoring.service.ts's computeSessionComparison() persists
-- the comparison with `upsert(..., { onConflict: 'retry_session_id' })`, but the
-- table only had a primary key on `id`, so Postgres rejected every write with
-- "there is no unique or exclusion constraint matching the ON CONFLICT
-- specification" (the error was ignored) and the stored comparison was never
-- saved. Add the missing constraint, after collapsing any duplicates.
-- =============================================================================

delete from session_retries a
using session_retries b
where a.retry_session_id = b.retry_session_id
  and (a.created_at, a.id) < (b.created_at, b.id);

alter table session_retries
  add constraint session_retries_retry_session_id_key unique (retry_session_id);
