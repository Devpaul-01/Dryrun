# Background Jobs & Asynchronous Processing

**Project:** DryRun — sales-practice simulator backend
**Scope:** The BullMQ queues, workers, scheduler and Redis coordination that run everything outside the HTTP request path, and every job handler that ships in this codebase.
**Audience:** Engineers operating, extending or reviewing the backend.

> This document describes the system as implemented in `backend/src/jobs/` and the call sites that enqueue into it. Where behaviour is a remaining gap rather than a design choice, it is called out in [§10 Known Limitations](#10-known-limitations) instead of being described as if it were intended. The reliability behaviour described here reflects the production-hardening work on the `audit/production-hardening` branch (idempotent handlers, checked writes, sweepers, deterministic provider references).

## Contents

1. [Overview](#1-overview)
2. [Architecture](#2-architecture)
3. [Queues and Workers](#3-queues-and-workers)
4. [Job Catalog](#4-job-catalog)
5. [Scheduler](#5-scheduler)
6. [Redis Usage](#6-redis-usage)
7. [Reliability](#7-reliability)
8. [Operating and Monitoring](#8-operating-and-monitoring)
9. [Adding a Job](#9-adding-a-job)
10. [Known Limitations](#10-known-limitations)

---

## 1. Overview

The Express API (`app.ts`) answers requests synchronously. Anything slow, external, bulk or time-driven is pushed onto **BullMQ** (Redis-backed) queues and handled by workers, so a slow AI provider, a malware scan or a data export never holds an HTTP connection open.

Three kinds of work live outside the request/response cycle:

1. **Deferred work triggered by a request.** Ending a session returns immediately; the debrief and skill scores are generated afterwards (`session.service.ts#endSession` → `generate_debrief` + `score_session_skills`). Uploads, persona synthesis, payment webhooks and data exports follow the same shape.
2. **Chained work triggered by another job.** Scoring enqueues skill-trend and curriculum recomputation; AV scanning enqueues extraction; extraction enqueues synthesis; a failed renewal enqueues its own next dunning attempt.
3. **Scheduled maintenance.** Sixteen cron schedules handle purges, archival, retention, weekly summaries, a human-review sample, the daily renewal check and the sweepers that re-drive lost work.

The user-facing consequence of this split is that the client never waits on AI-derivative work. It either polls (`GET /sessions/:id/debrief` and `…/comparison`), listens to a Supabase Realtime channel (`session:{id}`, `persona:{id}`), or receives a push notification — see `realtime/channels.ts` and the frontend's polling hooks.

---

## 2. Architecture

```mermaid
flowchart LR
    subgraph API["API process (app.ts)"]
        REQ["Routes / services<br/>enqueue()"]
        WH["Flutterwave webhook<br/>route"]
    end

    subgraph SCHED["Scheduler (jobs/scheduler.ts)"]
        CRON["16 job schedulers<br/>upsertJobScheduler"]
    end

    subgraph REDIS["Redis"]
        BQ[(BullMQ state)]
        RL[(Rate limits)]
        CA[(Caches)]
        LK[(Locks, idempotency,<br/>AI budget, cooldowns)]
    end

    subgraph Q["5 BullMQ queues (jobs/queues.ts)"]
        QA[ai-derivative]
        QP[persona-ingestion]
        QB[billing]
        QN[notifications]
        QM[maintenance]
    end

    subgraph W["Workers (jobs/index.ts) — one handler map, 30 handlers"]
        H["HANDLERS[job.name]"]
    end

    subgraph EXT["External"]
        AI[LLM gateway]
        FW[Flutterwave]
        EX[Expo Push / Resend / SMTP]
        AV[ClamAV]
        SB[(Supabase Postgres, Storage, Realtime)]
    end

    REQ -- enqueue --> Q
    WH -- enqueue --> QB
    CRON -- "cron fires" --> QM
    Q <--> BQ
    Q --> H
    H -- "enqueue follow-ups" --> Q
    H --> AI & FW & EX & AV & SB
```

**Key structural facts**

- **One handler map serves every queue.** `jobs/index.ts` builds a single `HANDLERS: Record<string, Handler>` keyed by job *name*, and every queue's worker looks its job up in that same map. Which queue a job runs on is decided only at the `enqueue()` call site (§3.3).
- **Sixteen schedules, on `maintenance` and `billing`.** `SCHEDULES` in `scheduler.ts` registers 16 cron entries: 14 on `maintenance` and the two billing sweepers (`sweep_webhook_events`, `sweep_stalled_dunning`) on `billing`. Two of them (`dispatch_weekly_summaries`, `check_renewals_due`) are lightweight *dispatchers* that fan work out onto the `notifications` and `billing` queues rather than doing it themselves.
- **No scheduler process.** A schedule lives inside Redis once registered. The worker process registers all sixteen at startup; nothing needs to be running at fire time other than workers consuming `maintenance` and `billing`.

---

## 3. Queues and Workers

### 3.1 Entry points

| Entry | Starts | Use |
|---|---|---|
| `server.ts` (`npm start`) | HTTP API only | Production, API tier |
| `jobs/index.ts` (`npm run start:worker`) | All 5 workers + schedule registration, no HTTP | Production, worker tier |
| `start-all.ts` (`npm run start:all`) | API + all 5 workers, one process | Local dev, staging, small deployments |

`start-all.ts` imports `startAllWorkers()` and `shutdownWorkers()` from `jobs/index.ts` rather than duplicating them. `jobs/index.ts`'s own `main()` is guarded by `require.main === module`, so importing it does not start a second set of workers or register a second set of signal handlers.

**Shutdown ordering.** All three entry points handle `SIGTERM`/`SIGINT`. In combined mode (`start-all.ts`) the HTTP listener closes first so no new request can enqueue a job, then the workers are closed (which waits for in-flight jobs), then PostHog is flushed. Closing workers first could let a request enqueue a job that no worker will ever pick up. The standalone worker (`jobs/index.ts`) closes its workers and exits; it does not flush PostHog.

### 3.2 The five queues

Declared in `jobs/queues.ts` (`QueueName`, `QUEUE_NAMES`). They are separate queues, not one generic queue, because their retry and priority needs differ: billing correctness matters more than throughput, notifications are cheap and high-volume, and AI-derivative work sits in between.

| Queue | Worker concurrency | Attempts | Backoff (exponential) | `removeOnComplete` | `removeOnFail` | Carries |
|---|---|---|---|---|---|---|
| `ai-derivative` | 8 | 3 | 5 s base | keep last 500 | keep last 1000 | Debriefs, scoring, skill trend, curriculum, consistency check, summarisation |
| `persona-ingestion` | 6 | 3 | 5 s base | keep last 500 | keep last 1000 | AV scan, source extraction, persona synthesis |
| `billing` | 3 | 5 | 10 s base | keep last 2000 | keep last 5000 | Webhook processing, renewal charges, webhook and dunning sweepers |
| `notifications` | 15 | 3 | 3 s base | keep last 1000 | keep last 500 | Weekly summaries, payment-failed email |
| `maintenance` | 2 | 3 | 5 s base | keep last 100 | keep last 200 | Purges, retention, archival, sampling, export, reapers/sweepers, push-receipt checks, both scheduled dispatchers |

- BullMQ's exponential backoff doubles per retry (`delay × 2^(attempt−1)`), so `ai-derivative` retries after about 5 s and then 10 s; `billing` retries after 10, 20, 40 and 80 s.
- Billing has its own dunning schedule on top of this — see `attempt_renewal_charge` in §4.4. The queue-level `attempts: 5` bounds retries of *webhook processing*, as the comment in `queues.ts` says.
- Concurrency is per worker process. Three worker processes give three times these numbers.
- Billing's low concurrency is deliberate. Because it is its own queue with its own worker, an AI-derivative backlog cannot delay a renewal charge in the queue (within one Node process the workers still share an event loop).

### 3.3 Enqueueing

Every call site uses the one `enqueue(queueName, jobName, data, options)` function in `jobs/queues.ts`. It merges the queue's default options (the table above) with per-call options and, when `options.idempotencyKey` is given, uses it as the BullMQ **job ID**. BullMQ ignores an `add()` for a job ID that already exists, which is how job-level deduplication works here (§7.2).

`getQueue(name)` lazily creates and caches one `Queue` per name for the life of the process. Its parameter is typed as `QueueName`, so a typo is a compile error. The one place a queue name arrives as an untyped string — the admin retry endpoint — is validated against `QUEUE_NAMES` in `retryJob()` before `getQueue` is called, so a mistyped name returns a clear `400` instead of silently creating a new Redis-backed queue.

### 3.4 Worker execution

`startWorker(queueName)` in `jobs/index.ts` creates a BullMQ `Worker` for the queue with the concurrency above. Each job goes through `dispatchJob()` (`jobs/dispatch.ts`), which:

1. looks up the handler by `job.name` in `HANDLERS`;
2. if none is registered, throws an `UnrecoverableError` — the job fails **immediately and permanently** (no retries) and appears in the failed/dead-letter feed, so a renamed job or a stale enqueue is visible instead of vanishing;
3. otherwise awaits the handler and logs `Job completed` with `queueName`, `jobName`, `jobId` and `durationMs`. A handler that throws is retried by BullMQ according to the queue's attempts and backoff.

The only worker event listener is `failed`, which logs `queueName`, `jobName`, `jobId` and the error.

Handlers are thin. They take the job payload and delegate to a service function (`runDebriefGeneration`, `recomputeSkillTrendForUser`, …) that the HTTP layer can also call. This is the same "services take plain parameters, never `req`/`res`" rule the API follows.

**Handler conventions** (enforced by review and by the tests in `backend/test/jobs`, `test/files`, `test/billing`, `test/coaching`):

- *Check, then skip.* A handler that would spend AI budget or money first checks whether its result already exists (a debrief, skill scores, a stored comparison, an existing provider charge) and returns without repeating the work.
- *Checked writes.* Every database write result is checked; a failure throws so BullMQ retries. Realtime "ready" events and follow-up jobs are only emitted after the row they announce exists.
- *Deterministic idempotency keys.* Every enqueue that can happen twice passes an `idempotencyKey` derived from the entity (for example `extract-<id>`, `av-scan-<uploadId>`, `trend:<sessionId>`, `webhook-<id>-w<window>`, `renewal-dunning:<sub>:<periodEnd>:<attempt>`).
- *Terminal vs transient.* Genuinely terminal outcomes (a rejected file, a parse the sandbox refuses) are recorded as a status and do not retry; transient ones (scanner outage, provider timeout, database blip) throw.

---

## 4. Job Catalog

All 30 handlers, registered in `HANDLERS` in `jobs/index.ts`. Job names are `snake_case` strings; the queue is fixed by the call site that enqueues them (or by `SCHEDULES` for cron jobs).

| Job | Queue | Triggered by | Idempotent? |
|---|---|---|---|
| [`generate_debrief`](#41-ai-derivative) | ai-derivative | `endSession`; `sweep_missing_debriefs` | Yes — skips when the debrief exists; keyed per session |
| [`score_session_skills`](#41-ai-derivative) | ai-derivative | `endSession`; `sweep_missing_debriefs` | Yes — skips when scores exist; keyed per session |
| [`recompute_skill_trend`](#41-ai-derivative) | ai-derivative | after `score_session_skills` | Yes — one upserted row per user/workspace/UTC day; keyed per session |
| [`recompute_curriculum`](#41-ai-derivative) | ai-derivative | after `score_session_skills` | Yes — one atomic RPC (`replace_curriculum_plan`); keyed per session |
| [`run_async_scoring_consistency_check`](#41-ai-derivative) | ai-derivative | every live turn | Yes — sets a flag; keyed per evaluation |
| [`summarize_conversation`](#41-ai-derivative) | ai-derivative | every 30th message | Yes — only a newer cutoff replaces a summary |
| [`av_scan_upload`](#42-persona-ingestion) | persona-ingestion | upload-complete | Yes — safe to re-run on a scanned upload |
| [`extract_persona_source`](#42-persona-ingestion) | persona-ingestion | `POST /personas/from-source` (clean upload or URL); `av_scan_upload` | Yes — keyed per source |
| [`synthesize_persona`](#42-persona-ingestion) | persona-ingestion | after extraction; or pasted text | Yes — conditional write on `updated_at` |
| [`process_webhook_event`](#43-billing) | billing | Flutterwave webhook route; `sweep_webhook_events` | Yes — `processed` flag + atomic RPC |
| [`attempt_renewal_charge`](#43-billing) | billing | `check_renewals_due`, its own dunning retry, `sweep_stalled_dunning` | Yes — deterministic provider reference, verified before any charge |
| [`sweep_webhook_events`](#43-billing) | billing | cron, every 5 minutes | Yes |
| [`sweep_stalled_dunning`](#43-billing) | billing | cron, hourly (:10) | Yes — same keys as the worker |
| [`send_payment_failed_email`](#44-notifications) | notifications | failed webhook payment | Yes — notification dedupe key |
| [`send_weekly_summary`](#44-notifications) | notifications | `dispatch_weekly_summaries` | Yes — keyed per workspace and ISO week |
| [`purge_expired_demo_sessions`](#45-maintenance) | maintenance | cron, hourly | Yes — delete by predicate |
| [`purge_soft_deleted_accounts`](#45-maintenance) | maintenance | cron, daily | Lock with heartbeat; transactional purge |
| [`purge_orphaned_uploads`](#45-maintenance) | maintenance | cron, hourly (:30) | Yes — delete by predicate |
| [`purge_expired_exports`](#45-maintenance) | maintenance | cron, daily | Yes — delete by age |
| [`archive_old_session_state_snapshots`](#45-maintenance) | maintenance | cron, weekly | Yes — delete by predicate |
| [`sample_ai_scoring_evaluations_for_review`](#45-maintenance) | maintenance | cron, weekly | Yes — only unsampled rows considered |
| [`purge_ai_scoring_evaluations`](#45-maintenance) | maintenance | cron, daily | Yes — bounded batched deletes |
| [`purge_old_notifications`](#45-maintenance) | maintenance | cron, daily | Yes — bounded batched deletes |
| [`check_push_receipts`](#45-maintenance) | maintenance | cron, every 15 minutes | Yes |
| [`reap_incomplete_subscriptions`](#45-maintenance) | maintenance | cron, hourly (:15) | Yes — delete by predicate |
| [`sweep_missing_debriefs`](#45-maintenance) | maintenance | cron, every 15 minutes | Yes — per-session keys |
| [`sweep_stuck_personas`](#45-maintenance) | maintenance | cron, every 10 minutes | Yes |
| [`export_user_data`](#45-maintenance) | maintenance | `GET /user/export` | Each request is a new job; the ready-email is deduplicated per job |
| [`dispatch_weekly_summaries`](#45-maintenance) | maintenance | cron, weekly | Yes — per-member keys include the ISO week |
| [`check_renewals_due`](#45-maintenance) | maintenance | cron, daily | Yes — dispatch key per subscription and period end |

### 4.1 `ai-derivative`

**`generate_debrief`** — payload `{ sessionId, workspaceId }`.
Skips when a debrief already exists. Otherwise builds a bounded transcript, asks the model for a strength, an improvement and a coachable moment, and upserts `session_debriefs` (`onConflict: 'session_id'`). The write is checked: a failure throws, so `debrief_ready` is never published for a debrief that does not exist. Then it publishes `debrief_ready` on the `session:{id}` Realtime channel and, if the user's `async_ready_push_enabled` preference is on, sends a push with the dedupe key `debrief_ready:{sessionId}` so a retried job never pushes twice.

**`score_session_skills`** — payload `{ sessionId, workspaceId }`.
Skips the AI call when scores exist. Generates six axis scores (clarity, value, discovery, objection handling, brevity, CTA strength), computes the composite as their plain mean, and upserts `session_skill_scores` (checked write). Side effects, in order: publish `scoring_ready`; `checkAndAwardBadges`; enqueue `recompute_skill_trend` and `recompute_curriculum` with per-session keys; and, when the session is a retry (`retry_of_session_id` set), compute the before/after comparison and upsert it into `session_retries` unless one is already stored. If the original session is not scored yet the comparison is skipped, and `GET /sessions/:id/comparison` serves the stored row or recomputes it on demand.

**`recompute_skill_trend`** — payload `{ userId, workspaceId }`.
Calls the `recompute_user_skill_trend` RPC: it averages the composite score over the user's last 30 scored sessions and **upserts** one `user_skill_trend` row per user, workspace and UTC day (so the table grows with days of activity, not sessions), prunes rows older than 400 days, then the cached trend is invalidated. No AI call.

**`recompute_curriculum`** — payload `{ userId, workspaceId }`.
Finds the user's weakest axis and any core scenario type not practised recently, then supersedes the `active` plan and inserts the new one (expires after seven days) in one atomic RPC (`replace_curriculum_plan`, migration 0033) that takes an advisory lock; a partial unique index (`curriculum_plans_one_active_uq`) makes a second active plan per user and workspace impossible even if the RPC were bypassed.

**`run_async_scoring_consistency_check`** — payload `{ evaluationId }`.
A cheap, rule-based monitor, deliberately not a second AI call. It reads the founder's message from `ai_scoring_evaluations.raw_response`, does a keyword tone read, and sets `flagged_for_review` when the model's interest delta disagrees sharply with the tone (negative tone with delta above +8, or positive tone with delta below −8). It flags and never blocks. Enqueued after every live turn, keyed per evaluation.

**`summarize_conversation`** — payload `{ sessionId, workspaceId, upToSequenceIndex }`.
Enqueued from `sendMessage` when the session's message count reaches a multiple of 30. The live-turn prompt carries the most recent messages plus a summary of everything older, compressed to under 120 words and prepended as a synthetic note; the summary covers the whole gap so there is no hole between it and the recent window, and a stale job can never overwrite a summary that already covers a later message. **Raw messages are never edited or deleted** — only what is sent to the model changes.

**Transcript bounds.** Debriefs, scoring and playbooks share `buildSessionTranscript`, which drops empty rows, caps each message at 2,000 characters and the whole transcript at 24,000, keeping the opening and the close of long conversations with an explicit "middle omitted" marker.

### 4.2 `persona-ingestion`

These three form a pipeline, backed by SQL state transitions (migration 0026) and deterministic job keys so a duplicate or retried job cannot double-process. Each stage publishes a status on the `persona:{id}` Realtime channel and enqueues the next with a deterministic key.

```mermaid
flowchart LR
    UC["POST /uploads/:id/complete"] --> A[av_scan_upload]
    A -->|"infected / wrong type / oversize"| X1["upload rejected,<br/>object deleted,<br/>persona failed"]
    A -->|"scanner down, retries exhausted"| X4["scan_error,<br/>object kept,<br/>persona failed"]
    A -->|"clean, persona_source"| E
    A -->|"clean, other purpose"| P1[upload marked processed]
    PP["POST /personas/from-source"] -->|"pasted text"| S
    PP -->|"URL, or already-clean upload"| E[extract_persona_source]
    E -->|extracted| S[synthesize_persona]
    E -->|"error / rejected content"| X2[extraction_failed]
    S -->|ok| R[ready_for_review]
    S -->|error| X3[synthesis_failed]
    SW[sweep_stuck_personas] -.->|"stuck > 30 min"| X3
```

**`av_scan_upload`** — payload `{ uploadId, workspaceId }`.
Verifies the upload belongs to the workspace, checks size and that the file's magic bytes match its declared type, then scans it with ClamAV. **Only a real detection (or a file that is not what it claims to be) rejects an upload** and deletes the object. A scanner outage or failed download **throws**, so BullMQ retries with backoff; if every attempt fails the upload is marked `scan_error`, the object is *kept* so the user can retry, and any persona waiting on it is failed instead of polling forever. A clean `persona_source` upload hands off to extraction through the shared exactly-once enqueue; extraction also refuses any upload whose `av_scan_status` is not `clean`, so the scan gate cannot be bypassed by ordering. Re-running for an already scanned upload is safe.

**`extract_persona_source`** — payload `{ personaId, personaSourceId, workspaceId, scenarioType?, sourceKind }`.
Extracts text per source kind. URLs go through `safeFetch` (DNS pinned to a validated address, every redirect re-validated, private/link-local/metadata ranges and IPv6 forms blocked, size and time limits). PDF and DOCX files are parsed in a **sandboxed child process** with memory, time and output limits. Images use a vision model; other MIME types are read as UTF-8 and truncated. Likely PII is flagged with a simple regex. Transient failures throw (retry); terminal ones (rejected content) mark the source `extraction_failed`, fail the persona with a reason and publish `extraction_failed`.

**`synthesize_persona`** — payload `{ personaId, personaSourceId, workspaceId, scenarioType? }`.
Resolves the initiating user from the persona row so a multi-member workspace never grounds a persona in another member's description. Generates the persona fields and writes them with a conditional update (`.eq('updated_at', capturedUpdatedAt)`): if the user edited the placeholder while synthesis ran, the update matches no rows and the worker skips its own write rather than overwriting the edit. Errors are caught, set `generation_status: 'failed'` with a reason, and publish `synthesis_failed`; `sweep_stuck_personas` is the backstop for any path that never reports.

### 4.3 `billing`

**`process_webhook_event`** — payload `{ webhookEventId }`.
Loads the stored `webhook_events` row and returns if it is already `processed`. It then **re-verifies the transaction with Flutterwave** (the webhook body alone is never trusted as proof of payment) and finds the subscription by the exact `pending_tx_ref` stored at checkout creation. Verification distinguishes outcomes: a provider outage or an unknown result **throws** (BullMQ retries) and is never recorded as a failed payment; a verified payment whose amount or currency does not match the plan price is rejected with an alert; a verified payment with no matching pending subscription yet retries (the webhook can beat the checkout commit). A successful payment goes through the atomic, replay-safe `reconcile_successful_payment` RPC (activate the subscription, record the transaction, write the audit entry together). A failed payment enqueues `send_payment_failed_email`. The event is marked `processed` last, and `last_error` is recorded on failures.

**`sweep_webhook_events`** — every 5 minutes. Re-drives webhook events that were persisted but never finished (the enqueue failed, the process died after the `200`, or all retries were exhausted while the cause was transient), using a re-enqueue key that changes every few minutes. Events still unprocessed after 24 hours are marked `dead_lettered_at` with an `ALERT` log for a human.

**`attempt_renewal_charge`** — payload `{ subscriptionId, dunningAttempt?, firstFailedAt? }`.
DryRun, not Flutterwave, initiates every recurring charge: the charge is a tokenised card re-charge, and nothing on the provider side renews automatically.

1. Take the lock `renewal-lock:{subscriptionId}` — a heartbeat-extended, compare-and-delete Redis lock (`lib/redisLock`), so it cannot expire mid-charge or release another holder's lock. If it is held, log and return.
2. Skip a canceled subscription or one already renewed by an earlier run. Read the plan price (or the **pending downgrade plan**, which is billed and applied at this renewal), the owner's email and the last successful `card_token`.
3. **Verify by reference first.** The provider reference is deterministic — `dryrun-renewal-{subscriptionId}-{periodEndEpoch}-{attempt}` — and the provider is asked about it *before* any charge, so a retry after a crash or timeout finds the earlier charge instead of repeating it. Every provider call has a timeout; an unknown outcome throws so BullMQ retries and verifies again.
4. On success, call `reconcile_successful_payment` with the new period (and the pending plan, if any).
5. On failure (no card token, no owner email, or a declined charge): the `past_due` transition, the dunning attempt number and the next attempt time are written in one statement, the owner is emailed (a failed email is logged and deduplicated, never allowed to abort dunning), and the next attempt is enqueued with a deterministic key.

Dunning is an **absolute** schedule from the first failure: `firstFailedAt` is captured once and threaded through every retry payload, and each delay is `firstFailedAt + N days − now`, with `N` taken from `[1, 4, 8]`. So the attempts happen on day 0, 1, 4 and 8, and the failure of the day-8 attempt sets the subscription `canceled` and writes `subscription_canceled_dunning_exhausted` to the audit log. The offsets keep cancellation at or before the 10-day `PAST_DUE_GRACE_DAYS` window in `entitlements.ts`.

**`sweep_stalled_dunning`** — hourly. Finds `past_due` subscriptions whose recorded next attempt is overdue by more than 30 minutes (the process died between recording it and enqueueing it) and enqueues the attempt with the worker's own key, so a job that does exist is not duplicated.

### 4.4 `notifications`

**`send_payment_failed_email`** — payload `{ workspaceId }`. Emails the workspace owner through `notify()` with a dedupe key derived from the workspace and job ID.

**`send_weekly_summary`** — payload `{ userId, workspaceId, week? }`. Skips users with `weekly_summary_enabled = false`, and skips (sends nothing) when the user completed no sessions in the last seven days. Otherwise gathers sessions, days active, this-week and last-week composite scores, strongest and weakest axis, goals set and achieved, new badges, the best coachable moment and the current curriculum focus, and emails them, deduplicated per workspace and ISO week. A data-gathering error propagates so BullMQ retries it.

**How `notify()` behaves.** Every notification gets a `notifications_log` row first (the insert is checked). With a `dedupeKey` the row is unique per user and key: a retried job reuses it and delivers again only if the earlier attempt never succeeded. Delivery state (`delivered_at`, `delivery_error`) is recorded. An **email** that cannot be delivered throws `EmailDeliveryError` (Resend's `{ error }` result is checked; SMTP and Resend calls have timeouts), so the job is retried; request paths that send mail map it to `503 EMAIL_UNAVAILABLE`. **Push** is best-effort: a failure is recorded but never fails the caller. Accepted Expo tickets are stored in `push_receipts_pending`, and `check_push_receipts` removes tokens Expo reports as `DeviceNotRegistered`. A push token belongs to exactly one user — the latest registrant.

### 4.5 `maintenance`

| Job | What it does |
|---|---|
| `purge_expired_demo_sessions` | Deletes `demo_sessions` rows past `expires_at`. |
| `purge_soft_deleted_accounts` | Hard-deletes users whose `deleted_at` is older than the 14-day grace window, via the transactional `purge_account` function, so a first run succeeds for workspace owners. Holds `purge-soft-deleted-accounts-lock` (heartbeat-extended). Skips a user who still owns a workspace that has other active members. Failures are logged as `ALERT` and rethrown. |
| `purge_orphaned_uploads` | Deletes `uploads` rows (and their Storage objects) that were never completed or that ended `failed`/`processing`, once they are old enough and no attachment references them. |
| `purge_expired_exports` | Deletes generated data exports from Storage once older than the 7-day link lifetime plus a day. Listing and deletion results are checked. |
| `archive_old_session_state_snapshots` | For sessions completed more than 180 days ago **that already have both a debrief and skill scores**, deletes the per-turn `session_state_snapshots` rows. |
| `sample_ai_scoring_evaluations_for_review` | Picks up to 25 random `ai_scoring_evaluations` from the last seven days not yet sampled and marks them `sampled_for_human_review`, feeding `GET /admin/ai-scoring/sample`. |
| `purge_ai_scoring_evaluations` | Retention for raw AI input/output: deletes `ai_scoring_evaluations` older than 60 days (rows flagged for review: 180 days) in bounded batches. Overridable with `AI_EVALUATION_RETENTION_DAYS` and `AI_EVALUATION_FLAGGED_RETENTION_DAYS`. |
| `purge_old_notifications` | Deletes `notifications_log` rows older than 180 days (`NOTIFICATIONS_RETENTION_DAYS`) in bounded batches. |
| `check_push_receipts` | Resolves Expo push tickets older than 15 minutes into receipts and deletes dead device tokens; tickets past Expo's 24-hour retention are dropped. |
| `reap_incomplete_subscriptions` | Deletes abandoned `incomplete` checkout rows older than 24 hours (they never affect plan resolution). |
| `sweep_missing_debriefs` | Re-enqueues debrief and scoring jobs for sessions completed 10 minutes to 24 hours ago that still have no debrief (the queue was unavailable when the session ended). Per-session keys prevent duplicates. |
| `sweep_stuck_personas` | Marks personas still `generating` after 30 minutes as failed with a reason, fails their pending sources and publishes `synthesis_failed`, so the client stops polling. |
| `export_user_data` | Payload `{ userId }`. Collects the user's own data — paginated by keyset so nothing is silently truncated, every query checked — writes it as JSON to `exports/{userId}-{timestamp}.json` in Storage and emails a signed URL valid for 7 days. A failure throws, so BullMQ retries it. Workspace-level tables (subscriptions, payments, members) are deliberately excluded because they contain other people's data. |
| `dispatch_weekly_summaries` | Enqueues one `send_weekly_summary` job per active `workspace_members` row whose user is not soft-deleted, paginated by keyset (no row cap), keyed by member and ISO week. |
| `check_renewals_due` | Runs two disjoint paginated queries. **Due renewals** (`status = 'active'`, `canceled_at` null, `current_period_end` in the past) are dispatched to `attempt_renewal_charge` with `idempotencyKey = renewal-dispatch:{subscriptionId}:{current_period_end}`. **Cancelled and expired** subscriptions (`canceled_at` set, period over) are finalised to `canceled` with an audit entry and no charge. Query errors are logged as `ALERT` and rethrown. |

---

## 5. Scheduler

### 5.1 Registered schedules

All sixteen live in `SCHEDULES` in `jobs/scheduler.ts`. The job name doubles as the scheduler ID.

| Job | Queue | Cron | When |
|---|---|---|---|
| `purge_expired_demo_sessions` | maintenance | `0 * * * *` | Hourly, :00 |
| `reap_incomplete_subscriptions` | maintenance | `15 * * * *` | Hourly, :15 |
| `purge_orphaned_uploads` | maintenance | `30 * * * *` | Hourly, :30 |
| `sweep_stuck_personas` | maintenance | `*/10 * * * *` | Every 10 minutes |
| `sweep_missing_debriefs` | maintenance | `*/15 * * * *` | Every 15 minutes |
| `check_push_receipts` | maintenance | `*/15 * * * *` | Every 15 minutes |
| `sweep_webhook_events` | billing | `*/5 * * * *` | Every 5 minutes |
| `sweep_stalled_dunning` | billing | `10 * * * *` | Hourly, :10 |
| `check_renewals_due` | maintenance | `0 2 * * *` | Daily 02:00 |
| `purge_soft_deleted_accounts` | maintenance | `0 3 * * *` | Daily 03:00 |
| `purge_expired_exports` | maintenance | `30 3 * * *` | Daily 03:30 |
| `purge_ai_scoring_evaluations` | maintenance | `0 4 * * *` | Daily 04:00 |
| `purge_old_notifications` | maintenance | `15 4 * * *` | Daily 04:15 |
| `archive_old_session_state_snapshots` | maintenance | `0 4 * * 0` | Sunday 04:00 |
| `sample_ai_scoring_evaluations_for_review` | maintenance | `0 5 * * 1` | Monday 05:00 |
| `dispatch_weekly_summaries` | maintenance | `0 18 * * 0` | Sunday 18:00 |

Every schedule is registered with an explicit timezone: `SCHEDULER_TIMEZONE` (default `UTC`), so "daily 02:00" means the same thing on every host.

### 5.2 Registration

`registerSchedules()` runs inside `startAllWorkers()`, so every worker process and every combined-mode process calls it on boot. For each entry it calls BullMQ's `queue.upsertJobScheduler(jobName, { pattern: cron, tz }, { name: jobName, data })`.

That call is one atomic server-side operation ("create this scheduler, or update it in place if the ID exists"), so any number of replicas can boot at once without racing. It replaced BullMQ's deprecated repeatable-jobs API (`getRepeatableJobs` → `removeRepeatableByKey` → `add`), whose non-atomic read-delete-add sequence had needed a hand-rolled Redis lock around it. The lock was removed outright because the problem it solved no longer exists.

Two consequences to be aware of:

- The schedule lives in Redis, not in a running process. When a cron fires, BullMQ creates the job on `maintenance` and any worker consuming that queue picks it up.
- Registration only ever *upserts*. Deleting an entry from `SCHEDULES` does not remove its scheduler from Redis; remove it explicitly (§9).

The scheduler passes no job `opts`, so cron-fired jobs do not get the per-queue retry and retention defaults from §3.2 (see §7.1 and §10). Because every scheduled handler is idempotent and the sweepers re-check on the next tick, this is a deliberate trade-off rather than a correctness gap.

---

## 6. Redis Usage

Two `ioredis` connections (`config/redis.ts`, created lazily) back seven distinct concerns. Nothing in the backend talks to Redis outside these.

- `redisConnection()` is for **BullMQ only**: `maxRetriesPerRequest: null`, as BullMQ requires, so commands wait out an outage — right for a worker, wrong for an HTTP request.
- `redisApi()` is for **everything on the request path** (rate limiting, workspace-context cache, system config, caches, idempotency, locks, AI budget, health). It fails fast: a 2 s connect timeout, a per-command timeout (`REDIS_COMMAND_TIMEOUT_MS`, default 1.5 s), no offline queue and at most one retry. Each call site then applies an explicit policy.

| # | Concern | Where | Keys and mechanism |
|---|---|---|---|
| 1 | **Queues and scheduler** | `jobs/*` | BullMQ's own key space. |
| 2 | **Rate limiting** | `middleware/rateLimit.ts` | `ratelimit:{baseUrl}{path}:{identity}`, one atomic sliding-window Lua script (no non-atomic INCR/EXPIRE, no boundary bursts), counted **per route**, keyed by user ID or IP. Login and refresh have their own per-endpoint limits — see ARCHITECTURE.md §11. |
| 3 | **Caches** | `config/cache.ts`, `middleware/resolveWorkspace.ts`, `config/systemConfig.ts` | Read-through cache with direct-key and tag-set invalidation (tag sets expire after 24 h as a backstop); workspace context cached 30 s; `system_config` values cached 30 s. |
| 4 | **AI gateway key cooldown** | `modules/ai/fallbackChain.ts` | `ai-gateway-key-cooldown`, set (default 5 min, `AI_GATEWAY_KEY_COOLDOWN_SECONDS`) only when the gateway rejects this app's key with a 401/403. |
| 5 | **AI budget** | `modules/ai/fallbackChain.ts`, `config/redis.ts` | `ai-budget:{workspaceId}:{day}`, reserved by the `checkAndReserveBudget` **Lua script** so read, compare and increment are one atomic step. |
| 6 | **Request idempotency** | `lib/idempotency.ts`, `config/redis.ts` | `idempotency:{scope}:{key}`, scoped to user, session and a hash of the request body. The `claimIdempotencyKey` Lua script atomically claims the key; the claim is **heartbeat-extended** while the work runs, so a slow AI turn cannot lose it. The winner caches its result for 24 h; a losing caller waits (up to the long-wait limit) for that result instead of running the work again. A failed attempt clears its own claim at once. |
| 7 | **Locks and counters** | `attemptRenewalCharge.worker.ts`, `purgeSoftDeletedAccounts.worker.ts`, `modules/demo/demo.service.ts` | `renewal-lock:{subscriptionId}` and `purge-soft-deleted-accounts-lock`, both via `lib/redisLock` (`SET NX PX`, heartbeat-extended, released by compare-and-delete so a holder never frees someone else's lock); demo abuse counters (`INCR`, 24 h). |

**Why two of these are Lua scripts and the rest are not.** A single `INCR` or `SET NX` is already atomic. The AI budget and the idempotency claim were different: they did a plain read followed by a *conditional* write based on what was read, so two concurrent callers — on one instance or on two — could both pass the check. Moving the read, compare and write into one script closes that.

**Failure behaviour is explicit per call site.** When Redis is unreachable the API does not hang:

| Concern | Policy |
|---|---|
| Caches (`cached()`), workspace context, `system_config` reads | Fail open: fall through to Postgres (config falls back to the stored value, then to the code default) |
| Rate limiting | Fails open (requests are allowed, the error is logged) |
| Entitlement enforcement flag | Fails open and is logged; session quota is enforced in the database anyway |
| Idempotency claims, AI budget, locks | Need Redis for correctness: answered with `503` + `Retry-After` rather than risking duplicate work |
| Enqueueing a job | Times out after `ENQUEUE_TIMEOUT_MS` (default 3 s) with `503 Background processing is temporarily unavailable` |

Redis errors that reach the error handler map to `503`, not `500`. Redis is still a hard dependency for workers and for any request that needs one of the "503" behaviours above, but a cache or rate-limit outage no longer takes the whole API down.

**What Redis is not used for:** pub/sub (Realtime goes through Supabase), Streams, Redlock, or any dead-letter store beyond BullMQ's own failed-job sets.

---

## 7. Reliability

### 7.1 What actually gets retried

The per-queue retry settings in §3.2 are applied by `enqueue()`. Three things change how much of that applies:

- **Scheduled jobs get none of it.** The scheduler passes no job options (§5.2), so cron-fired jobs run with a single attempt, and a failure is retried by the next tick. This is acceptable because every scheduled handler is idempotent, bounded (keyset pages, batch limits) and throws on any failed query so the failure is visible.
- **Terminal outcomes are recorded, not retried.** A rejected upload, content the sandbox refuses to parse, or an unrecoverable persona failure is stored as a status and surfaced to the user; retrying would only delay the message. Everything *transient* (scanner outage, provider timeout, database error, unknown payment outcome, undeliverable email) throws and gets BullMQ's retries with backoff.
- **Handlers that rethrow** — webhook processing, renewal charging, the AV scan, extraction, exports, debriefs and scoring, email notifications — retry through BullMQ when enqueued via `enqueue()`.

### 7.2 Duplicate prevention

| Problem | Mechanism |
|---|---|
| Two renewal dispatches for the same subscription and billing period | Job ID `renewal-dispatch:{subscriptionId}:{current_period_end}`; BullMQ ignores an `add()` whose ID exists. |
| A renewal charged twice (retry, overlapping runs, crash after charge) | Deterministic provider reference per subscription, period and attempt, **verified with the provider before charging**; heartbeat Redis lock; canceled/already-renewed subscriptions skipped. |
| A webhook delivered twice | `webhook_events.provider_event_id` unique constraint; `processed` flag re-checked; replay-safe `reconcile_successful_payment` RPC (a second call with the same provider reference is a no-op). |
| A webhook whose enqueue was lost | `sweep_webhook_events` re-drives it with a rotating key; dead-lettered after 24 h. |
| Re-running a debrief, scoring, comparison or trend job | Check-then-skip, upserts keyed on `session_id` / `retry_session_id` / day, per-session job keys. |
| Duplicate email or push on a retried job | `notifications_log` dedupe key unique per user, with delivery state. |
| A persona stage running twice | Deterministic keys (`extract-<id>`, `av-scan-<uploadId>`) and exactly-once extraction hand-off. |
| Concurrent summarisation | Only a summary covering a later message replaces an older one. |
| Overwriting a user's edit with a stale persona synthesis | Conditional update on `updated_at` (§4.2). |
| Two replicas running the account purge | `purge-soft-deleted-accounts-lock` with a heartbeat. |
| A client retrying `POST /sessions/:id/messages`, session creation, or playbook generation | Request-level idempotency via the `Idempotency-Key` header (`lib/idempotency.ts`), heartbeat-extended and bound to user, session and body. |
| Two replicas registering the same cron schedule | `upsertJobScheduler` (§5.2). |
| Exceeding the monthly session quota concurrently | Advisory lock inside `create_active_session`. |

### 7.3 Failure recovery

BullMQ's failed set (capped by `removeOnFail`, §3.2) is the dead-letter store; an admin can inspect and retry from it (§8). Most failures also recover on their own:

| Failure | Recovery |
|---|---|
| A cron-fired job fails | The next scheduled run. |
| A renewal charge is declined | The dunning chain: attempts on day 0, 1, 4 and 8, then cancellation; `sweep_stalled_dunning` repairs a crash between recording an attempt and enqueueing it. |
| The enqueue after ending a session fails | `sweep_missing_debriefs` re-enqueues the debrief and scoring jobs. |
| A webhook is persisted but never processed | `sweep_webhook_events`. |
| A persona stays `generating` | `sweep_stuck_personas` marks it failed after 30 minutes. |
| A conversation summary fails | The next 30-message boundary produces a newer one. |
| An AI provider fails | The gateway walks the call type's model chain. A live turn that still fails surfaces an error to the user (nothing fake is saved), and the AI budget reservation is settled. |
| An email provider fails | The notification job retries with backoff; the failure is recorded on the `notifications_log` row. |

### 7.4 Crash recovery and shutdown

If a worker dies mid-job, BullMQ's lock on the job lapses and the job is reclaimed as stalled and run again by a live worker. Handlers tolerate a second run (§4 says how). On `SIGTERM`/`SIGINT` the worker calls `close()` on every `Worker`, which stops taking new jobs and waits for in-flight ones. There is no forced-exit timer, so a handler that never returns holds the process open until the orchestrator sends `SIGKILL`.

No worker sets `lockDuration` or a per-job timeout, so BullMQ's defaults apply. External calls carry their own timeouts (payment provider, email, Redis, enqueue, sandboxed parsing).

---

## 8. Operating and Monitoring

### 8.1 Running

```bash
# Production, split tiers (after `npm run build`)
npm start                # API only          -> node dist/server.js
npm run start:worker     # workers + schedules -> node dist/jobs/index.js
npm run start:all        # both in one process -> node dist/start-all.js

# Development (tsx watch)
npm run dev              # API only
npm run dev:worker       # workers only
npm run dev:all          # both
```

Run as many `start:worker` processes as needed against the same `REDIS_URL`; BullMQ hands each job to exactly one. Concurrency in §3.2 is per process. Every worker process re-registers the schedules on boot, which is safe (§5.2). Do not use `start:all` if API and worker capacity need to scale independently.

### 8.2 Admin endpoints

Mounted at `/api/v1/admin`; every route requires an authenticated user with the `is_admin` flag, plus the optional `ADMIN_ALLOWLIST_IPS` check (see [CONFIGURATION.md](./CONFIGURATION.md)).

| Endpoint | Purpose |
|---|---|
| `GET /jobs` | Per-queue counts of `waiting`, `active`, `failed` and `delayed` jobs. Also what `GET /health/deep` returns (admin-only). |
| `GET /jobs/dead-letter?cursor=&limit=` | Failed jobs from **all five queues merged** into one most-recent-first feed, with `queue`, `id`, `name`, `failedReason`, `failed_at` and `attempts_made`. The cursor is a per-queue timestamp watermark rather than a rank offset, so new failures arriving mid-walk cannot cause duplicated or skipped entries (`jobs/deadLetterPagination.ts`). |
| `POST /jobs/:id/retry` | Body `{ "queue": "<name>" }`. Validates the name against the five real queues (`400` otherwise), finds the job (`404` if absent) and calls BullMQ's `retry()`. Rate-limited. |
| `GET /ai-scoring/sample` | The weekly human-review sample built by `sample_ai_scoring_evaluations_for_review`. |

`GET /health/ready` is the unauthenticated readiness probe (pings Postgres and Redis).

### 8.3 Logging and alerting

Pino structured logs. Each worker logs `Job completed` (`queueName`, `jobName`, `jobId`, `durationMs`) on success and logs the error on `failed`. Critical paths prefix their message with `ALERT:` — failed webhook persistence, webhook processing, renewal charging and dispatch, and the account purge — so a log-based alert on that substring covers the cases that cost money or lose data.

**Sentry is not wired into the workers.** It is initialised in `app.ts` and called from the Express error handler, so only HTTP errors reach it. A failing job appears in the logs and the admin feed, nowhere else.

### 8.4 Debugging a failed job

1. `GET /api/v1/admin/jobs/dead-letter` — find the job's queue, ID, name and `failedReason`.
2. Search logs for its `jobId`, or for `ALERT:`, to see the surrounding context.
3. For billing, look at the `webhook_events` row (`processed`, `payload`) and the `subscriptions` row (`status`, `pending_tx_ref`, `current_period_end`) directly.
4. For persona or upload problems, read the `generation_status`, `persona_sources.status` and `uploads.status` / `av_scan_status` columns — these are the user-visible state the handlers write.
5. Fix the cause, then `POST /api/v1/admin/jobs/:id/retry`. Handlers are written to be safe to retry (§4 lists how), including `attempt_renewal_charge`, which verifies its provider reference before charging.

---

## 9. Adding a Job

1. **Write the logic as a service function** in the relevant `modules/*` folder, taking plain parameters. The worker handler should only unpack `job.data` and call it.
2. **Add a handler file** under `jobs/workers/` and register it in the `HANDLERS` map in `jobs/index.ts`. The key is the job name.
3. **Pick the queue.** Reuse one of the five (§3.2) unless the new work needs different retry, retention or concurrency; a new queue means adding it to `QueueName`, `QUEUE_NAMES` and `DEFAULT_JOB_OPTIONS` in `jobs/queues.ts`, to `QUEUE_CONCURRENCY` in `jobs/index.ts`, and to the separate `QUEUE_NAMES` list in `jobs/deadLetterPagination.ts` so its failures show up in the admin feed.
4. **Enqueue with `enqueue(queue, name, data, options)`** — not `getQueue().add()` — so the queue defaults and the enqueue timeout apply. Pass a deterministic `idempotencyKey` (derived from the entity) whenever two enqueues for the same logical work are possible.
5. **Make the handler safe to run twice** (upsert, conditional update, or a guard), and decide deliberately whether it should throw (get retried) or record a terminal failure and return.
6. **To schedule it**, add an entry to `SCHEDULES` in `jobs/scheduler.ts`. Remember that scheduled jobs get no retry options (§5.2), so the handler must be idempotent and throw on failure. To *remove* a schedule, also call `upsertJobScheduler`'s counterpart `removeJobScheduler(jobName)` once against the live Redis; deleting the entry alone leaves the old scheduler firing.

---

## 10. Known Limitations

Remaining gaps and deliberate trade-offs, traced to the code named. (The earlier list — unrecovered webhook enqueues, repeatable renewal charges, silent unknown jobs, unscanned extraction, silent export failures, non-idempotent email jobs and others — was fixed on the `audit/production-hardening` branch.)

1. **Scheduled jobs have one attempt and no retention policy.** The scheduler template passes no `opts` (§5.2, §7.1), so completed and failed records of cron jobs are not pruned automatically. Passing `attempts`, `backoff`, `removeOnComplete` and `removeOnFail` in the template would apply the per-queue policy.
2. **Observability is thin.** Workers listen only for `failed` (not `error` or `stalled`), emit no metrics, and do not report to Sentry (§8.3). There is no alert on "a scheduled job did not run", only the `ALERT:` log convention.
3. **No forced shutdown timeout** (§7.4), and no per-job timeout or custom `lockDuration`.
4. **No automated re-drive of exhausted jobs** other than the specific sweepers in §4; everything else stays in BullMQ's failed set for an admin to retry.
5. **Redis is still a hard dependency** of the workers and of idempotency, AI-budget and lock paths (§6); only caches, config and rate limiting degrade gracefully.
6. **`export_user_data` is not deduplicated per request**: each `GET /user/export` creates a new job (the ready-email is deduplicated per job, so a retry does not email twice).
7. **AI scoring evaluation review is manual.** `sample_ai_scoring_evaluations_for_review` only builds a queue; its value depends on someone reading `GET /admin/ai-scoring/sample`.
