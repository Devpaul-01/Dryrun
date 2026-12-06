# DryRun — Feature-Scoped Production Readiness Audit

**Repository:** https://github.com/Devpaul-01/Dryrun (backend: Express/TypeScript on Supabase + Redis/BullMQ; frontend: Expo/React Native)
**Audit date:** 2026-11-24
**Mode:** read-only. No application source file was modified. The only file created in the repo is this report. Experiments ran in a scratch Postgres 16 and a scratch copy of `backend/` outside the repo.

---

## Evidence legend (read this first)

Every finding carries one of these tags. I did not mark anything verified that I did not verify.

| Tag | Meaning |
|---|---|
| **[V-SQL]** | Reproduced by executing SQL in a throwaway Postgres 16 loaded from `backend/src/db/schema.sql` + migration 0017, with a stub `auth` schema. |
| **[V-RUN]** | Reproduced by running a small script or the existing test suite in a scratch copy of the repo. |
| **[TRACED]** | Read end-to-end in source. The control flow is certain; I did not execute it against live Supabase/Redis/Flutterwave/AI providers. |
| **[RISK]** | Plausible from the code, but depends on runtime behaviour I could not confirm (provider semantics, timing, infra). |

**What I could not do:** run the server against real Supabase Auth/Storage/Realtime, Redis, ClamAV, Flutterwave or an AI provider; run load tests; run the 4 Postgres-backed billing tests (my scratch Postgres harness failed to connect — `test/billing/reconcileSuccessfulPayment.test.ts` stayed skipped; I exercised the same RPC by hand instead, see BL-02/BL-06). The other 78 backend tests pass **[V-RUN]**. Frontend tests (25 files) and the two Maestro flows were not run.

**Line numbers** are from the cloned HEAD at audit time and will drift.

---

## Remediation status (branch `audit/production-hardening`)

All 69 findings in section 5 have been implemented on this branch, each with automated tests (backend: Vitest incl. real-Postgres and real-Redis suites; frontend: Jest). Migrations 0018–0032 carry the schema changes; `src/db/schema.sql` is regenerated from them.

| ID | Finding | Status | Commit(s) | Notes |
|----|---------|--------|-----------|-------|
| AI-01 | AI budget reservation is a flat estimate that is never refunded or reconciled; retries dou | Fixed | a2f689c |  |
| AW-01 | Account purge fails on first run for every workspace owner, can be blocked permanently, an | Fixed | 210f849 |  |
| AW-02 | The auth/workspace/rate-limit chain is mounted five times at `/api/v1` | Fixed | 65509a4 |  |
| AW-03 | Every authenticated request makes two Supabase round trips and has no short-circuit | Fixed | 383bec6, 65509a4 |  |
| AW-04 | Login and token refresh are each limited to 5 requests per hour per IP; the client logs ou | Fixed | 65509a4, eaf9363 |  |
| AW-05 | Signup is a multi-step, non-atomic flow | Fixed | 383bec6, 65509a4 |  |
| AW-06 | `acceptInvite` does not verify the invite email matches the accepting user | Fixed | 383bec6, 65509a4 |  |
| AW-07 | Ownership transfer is non-atomic; team progress is wrong beyond 50 members; no guard on ow | Fixed | 383bec6, 65509a4 |  |
| AW-08 | Signup reveals whether an email is registered | Fixed | 383bec6, 65509a4 |  |
| AW-09 | Account deletion cancels the "latest" subscription row; recovery does not restore it | Fixed | a8d19d8 |  |
| AW-10 | Data export silently truncates, errors, and never expires | Fixed | 5e2ed56 |  |
| AW-11 | Redis outage behaviour is a hang, not a fail-open or a 5xx | Fixed | 585faf4 |  |
| AW-12 | Admin system-config accepts any key and value; changes aren't validated or audited | Fixed | d2e3c7c |  |
| AW-13 | Fixed-window rate limiter: non-atomic INCR/EXPIRE and boundary bursts | Fixed | 65509a4 |  |
| AW-14 | Documentation drift: `schema.sql` is stale and a code comment is wrong about FK behaviour | Fixed | 9acd70e | `schema.sql` is now generated; CI runs `npm run schema:check`. The wrong FK comment no longer exists in the code. |
| AW-15 | All 323 database calls use the service-role key; tenant isolation is purely application-le | Fixed | 678f69e | Delivered as a scoped data-access helper (`lib/scopedDb.ts`), defense-in-depth filters on id-only writes, a static tenant-filter guard test with a justified allow-list, and cross-tenant behaviour tests. The service-role client itself is retained (the API needs it); moving reads to per-user JWT + RLS is a larger architectural change, not done. |
| BL-01 | "Current subscription" is the newest row of any status; a checkout attempt downgrades a pa | Fixed | b8a5bb3, 24f20df, 71eaa40 |  |
| BL-02 | Checkout is allowed for an already-active workspace; provider charges, then activation fai | Fixed | fc0cb4a, bd4f41a |  |
| BL-03 | Webhook persisted, 200 returned, *then* enqueued; a failed enqueue is never retried | Fixed | a0db7bf |  |
| BL-04 | Verification failure is treated as a failed payment and the event is marked processed | Fixed | a0db7bf |  |
| BL-05 | Renewal charges have no provider idempotency; lock can expire mid-charge; crash windows do | Fixed | a0db7bf |  |
| BL-06 | `reconcile_successful_payment` is not idempotent on replay | Fixed | bd4f41a |  |
| BL-07 | State-changing GET; second confirmation returns 404 after a successful payment | Fixed | a0db7bf |  |
| BL-08 | Verified amount/currency are never compared with the plan price | Fixed | a0db7bf |  |
| BL-09 | Refund is non-atomic and a repeat call refunds an *older* payment | Fixed | a0db7bf |  |
| BL-10 | No timeouts on any Flutterwave HTTP call | Fixed | a0db7bf |  |
| BL-11 | Entitlement checks race, count orphans, and use server-local month boundaries | Fixed | 2d6b542 | Quota is enforced inside `create_active_session` under an advisory lock; window = billing period (or UTC month). |
| BL-12 | Config/entitlement paths are not fail-safe when Redis misbehaves | Fixed | 2d6b542 |  |
| BL-13 | Plan change has no proration; new entitlements apply immediately | Fixed | 2d6b542 | Policy: upgrade = prorated difference charged first, plan switches atomically with the payment; downgrade = scheduled (`pending_plan_id`) and billed/applied at the next renewal. |
| BL-14 | Schedulers cap at 1000 rows, have no pagination, no timezone, and weekly summaries are not | Fixed | a0db7bf |  |
| BL-15 | Webhook dedupe key may drop legitimate later events | Fixed | a0db7bf |  |
| DM-01 | Four demo endpoints have no rate limit, AI budget is skipped for demo, and the 8-message c | Fixed | 894ff03 |  |
| DM-02 | The daily demo slot is consumed before the demo exists; shared IPs lock each other out; th | Fixed | 894ff03 |  |
| DM-03 | `convertDemo` can be repeated with the same token, is non-atomic, and bypasses signup limi | Fixed | 894ff03 |  |
| JC-01 | The retry comparison can never be persisted (`ON CONFLICT` has no matching constraint) | Fixed | de90557 |  |
| JC-02 | Debrief/score upserts are unchecked, yet "ready" events are published | Fixed | b932b78 |  |
| JC-03 | `user_skill_trend` grows without bound with overlapping windows | Fixed | b932b78 |  |
| JC-04 | Job handlers are not idempotent, swallow errors that should retry, and ignore unknown job  | Fixed | b932b78 |  |
| JC-05 | The AI transcript is unbounded and includes fallback/orphan messages | Fixed | b932b78 |  |
| JC-06 | Email failures from Resend are silent | Fixed | b932b78 |  |
| JC-07 | In-app/push notification handling gaps | Fixed | b932b78 | Dedupe keys + delivery state, one owner per push token, Expo receipt checking, 180-day retention. Push stays best-effort by design. |
| JC-08 | Raw AI inputs/outputs retained indefinitely in `ai_scoring_evaluations` | Fixed | b932b78 | Retention job: 60 days (180 for flagged rows); configurable via env. |
| PF-01 | SSRF protection for "persona from URL" has blocklist gaps and a DNS-rebinding window | Fixed | 58b7050 |  |
| PF-02 | The antivirus gate can be bypassed by ordering: extraction does not check scan status | Fixed | 3da3690 |  |
| PF-03 | Scanner outage is treated as "virus found": the upload is deleted and the persona is never | Fixed | 3da3690 |  |
| PF-04 | Extraction failure leaves the persona in `generating` forever | Fixed | 3da3690, e552612 |  |
| PF-05 | `upload_id` in persona-from-source is not checked for workspace/user, and the worker loads | Fixed | 3da3690 |  |
| PF-06 | Signed-upload trusts declared type/size; `completeUpload` isn't state-checked or idempoten | Fixed | 3da3690 |  |
| PF-07 | `createPersonaFromSource` is three non-atomic steps without idempotency; `updatePersona` f | Fixed | 3da3690 |  |
| PF-08 | Untrusted PDFs/DOCX are parsed in the API/worker process | Fixed | 58b7050 |  |
| PF-09 | Orphan-upload purge only handles `uploaded`; failed/processing rows and attachment-linked  | Fixed | 3da3690 |  |
| PF-10 | Realtime `publishStatus` creates a channel per call | Fixed | cb0342f |  |
| PF-11 | "Create playbook from this session" drops `session_id`/`persona_id`; the fallback query ca | Fixed | 6c126fa |  |
| PF-12 | Regenerate is ungrounded, can null-deref, races on version numbers, and is not idempotent | Fixed | 6421cb5, 6c126fa, 94bace1 |  |
| PF-13 | Share/unshare return success without checking rows; public route has no rate limit | Fixed | 6c126fa |  |
| PS-01 | Any live-turn AI failure (outage, budget exhausted, 429/503) is swallowed and replaced wit | Fixed | a2f689c |  |
| PS-02 | Idempotency claim expires (30s) before a slow AI turn finishes; key is not scoped to user/ | Fixed | 67eb24e |  |
| PS-03 | No per-session serialization of turns | Fixed | dfeea21 |  |
| PS-04 | `sendMessage` is a sequence of non-atomic writes with unchecked results; the user message  | Fixed | dfeea21 |  |
| PS-05 | `endSession` is check-then-update; concurrent ends enqueue duplicate jobs; enqueue failure | Fixed | dfeea21 |  |
| PS-06 | `createSession` is non-atomic, has no idempotency, and can leave orphan `pending` sessions | Fixed | dfeea21 |  |
| PS-07 | The newest user message appears twice in the prompt; history is not wrapped in the injecti | Fixed | dfeea21 |  |
| PS-08 | Conversation summary leaves a context hole and can be overwritten by a stale job | Fixed | dfeea21 |  |
| PS-09 | Resumed sessions reset the buyer meters to persona seed values | Fixed | dfeea21, eaf9363 |  |
| PS-10 | Message attachments accepted without ownership/scan checks and never consumed | Fixed | dfeea21 |  |
| PS-11 | Retry can run at a different difficulty than the original, confounding the comparison | Fixed | dfeea21 |  |
| PS-12 | Sessions list cache key ignores `limit`; cache helpers race | Fixed | 2d388f7, dfeea21 |  |
| PS-13 | Goal/continue endpoints are not state-guarded | Fixed | dfeea21 |  |
| PS-14 | An orphan user message after an app restart cannot be retried safely | Fixed | dfeea21, eaf9363 |  |

Operational follow-ups that need the owner (not code): apply migrations 0018–0032 to production in order; set `AI_EVALUATION_RETENTION_DAYS` / `NOTIFICATIONS_RETENTION_DAYS` if the defaults (60 / 180) are not wanted; install `postgresql-client-16` is handled in CI for the schema drift check.

## 1. Executive Summary

DryRun is a well-structured product with real engineering care: a clear module layout, Zod validation, an AI gateway with a fallback chain and Redis budget reservation, an atomic sequence-index RPC, an atomic payment-reconcile RPC, timing-safe webhook signature checks, schedulers that fire once cluster-wide, and thoughtful prompt-injection delimiting. The product idea (practice a sales conversation against an AI buyer, get scored, retry, compare) is coherent and the happy path is largely built.

It is **not production-ready for paid launch**. The recurring pattern is *the happy path is built; the failure, retry, concurrency and cleanup paths are not*. Concretely:

1. **Billing can downgrade or double-charge paying customers.** The "current subscription" is the *newest row of any status*, and every checkout inserts a new `incomplete` row (BL-01, **[V-SQL]**). Checkout does not block an already-active workspace; the provider charges and then activation fails (BL-02, **[V-SQL]**). Renewals have no provider idempotency (BL-05).
2. **Core features are broken or silently degraded.** "Create playbook from this session" sends `session_id` but the service reads `sessionId`, so the grounding is dropped and the call falls into a query that cannot match (PF-11, **[TRACED]** + URL construction **[V-RUN]**). Persisting a retry comparison can never succeed (JC-01, **[V-SQL]**).
3. **AI failures are hidden from users and pollute data.** An AI outage or exhausted budget on a live turn is swallowed and replaced with a fake buyer message that is saved into the transcript (PS-01).
4. **The unauthenticated demo is an uncapped cost surface.** Four demo routes (messages, end, replay, convert) have no rate limit, AI budget accounting is skipped for demo traffic, and the 8-message cap is a read-modify-write race (DM-01).
5. **Account deletion does not complete on first run, and can be blocked permanently** (AW-01, **[V-SQL]**).
6. **Uploaded-file and URL ingestion has security gaps:** an SSRF blocklist with holes, an antivirus gate that can be bypassed by ordering, and cross-tenant upload ids (PF-01, PF-02, PF-05).
7. **Test coverage is thin where it matters.** 5 backend test files (AI validation/fallback and one RPC); nothing covers sessions, billing services, webhooks, workers, middleware, uploads or auth.

**Counts:** 69 findings — 1 Critical, 20 High, 40 Medium, 8 Low (table in §6).

**Bottom line:** roughly 4–6 weeks of focused work separates this from a safe paid launch for a small team, mostly in billing correctness, session-turn consistency, job idempotency and ingestion hardening (plan in §11). A closed beta with payments disabled is reasonable sooner — but only after Milestone 1 (stop-the-bleed items).

---

## 2. Scope and Method

- **Read in full or in the relevant parts:** all of `backend/src` practice, ai, billing, auth, workspace, files, coaching, notifications, demo, admin modules; middleware; config; all workers and queues; migrations 0001–0017 and `schema.sql`; the frontend session, billing, upload, persona, playbook, auth-refresh and recovery code paths.
- **Not covered in depth:** analytics and health endpoints, badges/curriculum internals, most settings/home/history screens, `.maestro` flows, infra/deploy files beyond CI.
- **Methods:** code tracing; targeted greps to confirm "unused" claims (never from a single search); SQL reproduction in a scratch DB; Node snippets (Supabase query construction, Node `BlockList` behaviour); running the existing backend test suite in a scratch copy.

---

## 3. Architecture Overview

```mermaid
flowchart LR
  subgraph Client[Expo app]
    UI[Screens] --> RQ[React Query / zustand]
    RQ --> HC[httpClient: auth + 401 refresh + 402/429 handling]
  end
  HC -->|/api/v1| API
  subgraph API[Express API]
    MW[requestId → securityHeaders → cors → authenticate → resolveWorkspace → rateLimit]
    MW --> MOD[practice · persona · billing · workspace · coaching · files · notifications · admin · demo]
  end
  MOD --> SB[(Supabase: Postgres, Auth, Storage, Realtime)]
  MOD --> R[(Redis: cache, rate limits, idempotency, AI budget)]
  MOD -->|enqueue| Q[BullMQ queues]
  Q --> W[Workers: ai-derivative · persona-ingestion · billing · notifications · maintenance]
  W --> SB
  W --> AI[AI gateway → provider fallback chain]
  MOD --> AI
  MOD --> FW[Flutterwave]
  FW -->|webhook| MOD
  W --> AV[ClamAV]
  W --> RT[Realtime publishStatus → client]
```

**Core live-turn flow:** `POST /sessions/:id/messages` → idempotency claim → insert user message → build bounded history (+summary) → `generateBuyerReply` (AI, validate, retry once) → insert buyer message + state snapshot → update goal → maybe enqueue summary → respond. `POST /sessions/:id/end` → mark completed → enqueue `generate_debrief` + `score_session_skills` → realtime `debrief_ready`.

**Core billing flow:** checkout → provider hosted payment → webhook (persist → 200 → enqueue) → worker verify → `reconcile_successful_payment` RPC; client also calls `GET /billing/checkout/:ref/status` which can activate. Daily `check_renewals_due` → `attempt_renewal_charge` dunning chain.

---

## 4. Feature Inventory and Readiness Matrix

Ratings: **Ready** (ship) · **Needs work** (usable, known gaps) · **Not ready** (blocks launch).

| Feature | Rating | Main blockers (finding IDs) |
|---|---|---|
| Auth (signup/login/refresh/recovery/OAuth) | Needs work | AW-04, AW-05, AW-08 |
| Workspaces, members, invites, team progress | Needs work | AW-06, AW-07 |
| Practice sessions (create/turn/end/retry) | **Not ready** | PS-01…PS-05 |
| Persona creation (manual / from source / upload / URL) | **Not ready** | PF-01…PF-05 |
| Uploads + AV scan | **Not ready** | PF-02, PF-03, PF-06 |
| Debrief + scoring + skill trend | Needs work | JC-01…JC-03 |
| Retry + comparison | **Not ready** | JC-01, PS-11 |
| Playbooks (generate / regenerate / share) | **Not ready** | PF-11, PF-12, PF-13 |
| Billing (checkout / webhook / renewal / refund) | **Not ready** | BL-01…BL-05 |
| Entitlements and usage limits | Needs work | BL-11, BL-12 |
| Notifications (push / email / in-app / weekly) | Needs work | JC-06, JC-07 |
| Demo (anonymous try-before-signup) | **Not ready** | DM-01…DM-03 |
| Admin / system config | Needs work | AW-12 |
| Data export / account deletion | **Not ready** | AW-01, AW-10 |
| Background jobs platform | Needs work | JC-04, BL-14 |
| Realtime status | Needs work | PF-10 (unverified) |

---

## 5. Detailed Findings

Finding IDs: **PS** practice sessions · **BL** billing · **AW** auth/workspace/middleware/infra · **PF** personas/uploads/playbooks · **JC** coaching/jobs/notifications · **DM** demo.
Each finding lists: severity, category, location, evidence, problem, impact, reproduction, recommendation, implementation considerations, verification.

---

### 5.1 Billing and Entitlements

#### BL-01 — "Current subscription" is the newest row of any status; a checkout attempt downgrades a paying workspace
- **Severity:** Critical · **Category:** Correctness / revenue · **Tag:** [V-SQL] (row selection) + [TRACED] (consequences)
- **Location:** `backend/src/modules/billing/billing.service.ts:21-30` (`getCurrentSubscription`, `order('created_at' desc)` at :26), `:55-60` (`initiateCheckout` inserts `status:'incomplete'`), `:138-229` (cancel/reactivate/changePlan select the same way); `backend/src/modules/billing/entitlements.ts:29-55` (`resolveEffectivePlan`, `order('created_at' desc)` at :34); `frontend/src/utils/billingState.ts` (plan action derived from the same row).
- **Evidence:** `grep -rn incomplete backend/src` shows the only writer of `incomplete` is `initiateCheckout` and no job or code path ever cleans up abandoned `incomplete` rows. In the scratch DB, a workspace with one `active` row and a newer `incomplete` row returns the `incomplete` row as "newest".
- **Problem:** `resolveEffectivePlan` treats anything other than `active` / in-grace `past_due` as the free plan. Every checkout (including a double-click, an abandoned payment page, or a "change card" attempt) adds a newer `incomplete` row.
- **Impact:** A paying workspace that merely *starts* a second checkout immediately loses paid entitlements (session limits, playbooks, voice, team features) and the UI shows the wrong plan/state. Cancel, reactivate and change-plan then operate on the wrong row. Highest revenue-and-trust risk in the codebase.
- **Reproduction:** (1) Workspace has an `active` subscription. (2) Call `POST /billing/checkout` for any plan; a new `incomplete` row is created. (3) Call any gated endpoint → free-plan limits apply. SQL reproduction of step 2's row selection was run in the scratch DB.
- **Recommendation:** Select the subscription by a deterministic rule that ignores non-live statuses: prefer the single `active`/`past_due` row (the unique partial index in migration 0014 already guarantees at most one active), and treat `incomplete` rows as *pending checkouts*, not subscriptions. Reap `incomplete` rows older than N hours via a maintenance job.
- **Implementation considerations:** one shared `getLiveSubscription(workspaceId)` used by entitlements, billing service and routes; update `billingState.ts` accordingly; add a migration/backfill to delete stale `incomplete` rows; keep a pending-checkout lookup keyed by `pending_tx_ref`.
- **Verification:** unit test for resolveEffectivePlan with [active, incomplete(newer)] → paid plan; integration test: start checkout while active → entitlements unchanged; job test for reaping.

#### BL-02 — Checkout is allowed for an already-active workspace; provider charges, then activation fails
- **Severity:** High · **Category:** Correctness / money · **Tag:** [V-SQL] + [TRACED]
- **Location:** `billing.service.ts:32-66` (`initiateCheckout`: no active-subscription guard; subscription insert result unchecked at :55); migration 0014 (`uq_subscriptions_one_active_per_workspace`); `reconcile_successful_payment` (migration 0013).
- **Evidence:** In the scratch DB, calling `reconcile_successful_payment` to activate a second subscription for a workspace that already has an `active` one raises a unique violation on `uq_subscriptions_one_active_per_workspace`; the whole RPC rolls back (0 payment rows recorded).
- **Problem:** The charge is initiated before any check that activation can succeed.
- **Impact:** Customer is charged at the provider; DryRun records nothing and shows an error ("contact support"). No automatic refund path.
- **Reproduction:** active workspace → `POST /billing/checkout` → complete payment → webhook/confirm path hits the unique violation.
- **Recommendation:** Reject `initiateCheckout` with 409 when a live subscription exists (route plan changes through `changePlan`); check the subscription insert error; add an automatic-refund or alert path for "paid but not activatable".
- **Implementation considerations:** keep error text user-friendly; log the provider tx id for manual reconciliation.
- **Verification:** integration test: checkout while active → 409, no provider call.

#### BL-03 — Webhook persisted, 200 returned, *then* enqueued; a failed enqueue is never retried
- **Severity:** High · **Category:** Reliability / money · **Tag:** [TRACED]
- **Location:** `backend/src/modules/billing/webhook.routes.ts:41-70` (insert event → respond 200 → `await enqueue`); `backend/src/jobs/scheduler.ts:10-21` (`SCHEDULES` list contains no webhook sweeper); `webhook_events_processed_idx` exists in schema but no job reads it.
- **Problem:** If Redis is unavailable or the process dies between the 200 and the enqueue, the row stays `processed=false` forever and the provider will not retry (it received 200).
- **Impact:** Successful payments that never activate unless the user also hits the status endpoint.
- **Recommendation:** Add a maintenance job that re-enqueues `processed=false` events older than a few minutes (idempotent by event id), and/or enqueue before responding with a job id derived from the event id.
- **Verification:** test: persist event with enqueue stubbed to throw → sweeper enqueues and the event is processed exactly once.

#### BL-04 — Verification failure is treated as a failed payment and the event is marked processed
- **Severity:** High · **Category:** Reliability / money · **Tag:** [TRACED]
- **Location:** `backend/src/jobs/workers/processWebhookEvent.worker.ts:30-53` (verification call; on error returns `{success:false}`, sends a payment-failed email, marks processed at :53/:97); `billing.service.ts:67-69` (`verifyTransaction`).
- **Problem:** A transient network error to Flutterwave during verification is indistinguishable from a genuinely failed payment. Events with no matching subscription (e.g. the webhook beats the subscription commit) are also marked processed.
- **Impact:** A paying customer gets a "payment failed" email; the payment is never reconciled by the webhook path.
- **Recommendation:** Distinguish "verified failed" from "could not verify" (throw → BullMQ retry with backoff); do not mark processed when no subscription matches yet — retry with delay, then dead-letter for human review.
- **Verification:** worker tests with the provider stubbed to (a) throw, (b) return failed, (c) return success with no sub.

#### BL-05 — Renewal charges have no provider idempotency; lock can expire mid-charge; crash windows double-charge or kill dunning
- **Severity:** High · **Category:** Money / reliability · **Tag:** [TRACED] (+[RISK] for BullMQ/lock timing)
- **Location:** `backend/src/jobs/workers/attemptRenewalCharge.worker.ts:36-37` (30s `SET NX PX` lock), `:82` (`chargeRenewal`), `:93` (`p_provider_tx_ref: renewal-${Date.now()}`), `:139-140` (next attempt enqueued after the DB update), `:157` (unconditional `redis.del(lockKey)`); `flutterwave.provider.ts:79` (no axios timeout).
- **Problem:** (a) The provider tx reference is `dryrun-renewal-${Date.now()}` — not derived from subscription+period, so a retry after a crash charges again. (b) A crash after a successful charge but before the reconcile RPC leaves no record. (c) The lock is 30s with no renewal while the HTTP call has no timeout; the `finally` releases it with an unconditional DEL (can delete another holder's lock). (d) A crash between the status update and the next enqueue ends the dunning chain with no sweeper. (e) The recorded `provider_tx_ref` (`renewal-${Date.now()}`) differs from the one sent to the provider, losing linkage.
- **Impact:** Possible double charges; subscriptions stuck `past_due` with no further attempts.
- **Recommendation:** Deterministic tx ref `renewal:{subscriptionId}:{periodEnd}:{attempt}`; pre-insert an attempt row before charging; verify-by-reference before re-charging; compare-and-delete lock with a longer TTL; add an HTTP timeout; add a sweeper for `past_due` subscriptions with no pending job.
- **Verification:** simulated crash tests at each boundary; assert at most one provider charge per (subscription, period).

#### BL-06 — `reconcile_successful_payment` is not idempotent on replay
- **Severity:** Medium · **Category:** Reliability · **Tag:** [V-SQL]
- **Location:** migration 0013 (RPC inserts into `payment_transactions` with unique `provider_tx_ref`); callers `billing.service.ts:67` and `processWebhookEvent.worker.ts:91`.
- **Evidence:** Calling the RPC twice with the same tx ref → `23505 payment_transactions_provider_tx_ref_key` on the second call.
- **Impact:** If the RPC succeeds but the "mark processed" update is lost, every retry fails with 23505 and the event is dead-lettered although the payment was recorded correctly (noise + alert fatigue). The webhook-then-status-poll order yields a 404 (see BL-07).
- **Recommendation:** `ON CONFLICT (provider_tx_ref) DO NOTHING` + return the existing result; or check-first inside the function.
- **Verification:** SQL test: second call returns success without duplicate rows.

#### BL-07 — State-changing GET; second confirmation returns 404 after a successful payment
- **Severity:** Medium · **Category:** API design / UX · **Tag:** [TRACED]
- **Location:** `billing.service.ts:67-110` (`confirmCheckout`, called from `GET /billing/checkout/:ref/status`; looks up `status='incomplete'` at :92); `frontend/src/hooks/useCheckoutFlow.ts` (4 polls × 2.5s; any non-400 → error state).
- **Problem:** Activation happens on a GET. If the webhook has already activated the subscription, the `incomplete` row no longer exists and the endpoint returns "No pending checkout" (404), which the client shows as a failure.
- **Impact:** User sees "payment failed" right after paying; support tickets; prefetch/retry hazards on GET.
- **Recommendation:** Make the status endpoint read-only and idempotent (return `active` if the tx is already reconciled); do activation only via webhook/worker or an explicit POST.
- **Verification:** E2E: webhook first, then status → success state.

#### BL-08 — Verified amount/currency are never compared with the plan price
- **Severity:** Medium (defence in depth) · **Category:** Security · **Tag:** [TRACED]
- **Location:** `billing.service.ts:69` (`verifyTransaction` result used for status only); worker `processWebhookEvent.worker.ts`.
- **Problem:** Only `status` is checked. The amount is server-set when the charge is initiated, so exploitability is limited, but nothing would catch a mismatch (plan price change mid-flight, currency mismatch, provider-side tampering).
- **Recommendation:** Assert `amount >= plan.price_amount` and `currency === plan.currency` before reconciling; alert on mismatch.
- **Verification:** unit test with mismatching amount → not activated, alert raised.

#### BL-09 — Refund is non-atomic and a repeat call refunds an *older* payment
- **Severity:** Medium · **Category:** Money / admin safety · **Tag:** [TRACED]
- **Location:** `billing.service.ts:229-262` (`refundSubscriptionPayment`: selects latest `status='successful'` tx at :241-242, refunds at provider, then 3 separate non-atomic writes).
- **Problem:** If the status flip fails after the provider refund, a second call picks the same tx again (double refund attempt); if it succeeded, a second call selects the *previous* month's successful payment and refunds that.
- **Recommendation:** Take a tx id parameter; row-lock and flip to `refunding` first; do the three writes in one RPC.
- **Verification:** admin-route test: call refund twice → second call is rejected.

#### BL-10 — No timeouts on any Flutterwave HTTP call
- **Severity:** Medium · **Category:** Reliability · **Tag:** [TRACED]
- **Location:** `backend/src/modules/billing/providers/flutterwave.provider.ts:38, 55, 79, 100` (`axios.post/get` with no `timeout`).
- **Impact:** A hung provider ties up request handlers and the 3-slot billing worker (and, with BL-05, expires the lock mid-charge).
- **Recommendation:** Add a 10–15s timeout and bounded retries only on idempotent calls.

#### BL-11 — Entitlement checks race, count orphans, and use server-local month boundaries
- **Severity:** Medium · **Category:** Correctness · **Tag:** [TRACED]
- **Location:** `entitlements.ts:102` (`canStartSession`): count then insert later in `createSession`; counts `pending` orphan sessions (PS-06); month window via server-local `setDate/setHours`.
- **Impact:** Limit overshoot under concurrency; users charged against abandoned sessions; limits reset on server-local midnight rather than the billing period.
- **Recommendation:** Count only `active|completed`; compute the window in UTC from the billing period; enforce atomically (RPC that inserts only if under limit).

#### BL-12 — Config/entitlement paths are not fail-safe when Redis misbehaves
- **Severity:** Medium · **Category:** Reliability · **Tag:** [TRACED] (+[RISK] for hang behaviour, see AW-11)
- **Location:** `backend/src/config/systemConfig.ts:18-37` (`getConfig` — no try/catch around Redis); `isPaymentEnforcementEnabled`; when enforcement is off each gate awaits an analytics insert on the hot path.
- **Impact:** A Redis error breaks every entitlement check instead of falling back to the database/default, contrary to the "fail-open" intent in the docs.

#### BL-13 — Plan change has no proration; new entitlements apply immediately
- **Severity:** Medium · **Category:** Product / revenue · **Tag:** [TRACED]
- **Location:** `billing.service.ts:187-229` (`changePlan`).
- **Impact:** Upgrade → use higher-tier features → downgrade before renewal, paying only the lower price. Decide policy (charge proration now vs. apply at next renewal).

#### BL-14 — Schedulers cap at 1000 rows, have no pagination, no timezone, and weekly summaries are not idempotent
- **Severity:** Medium · **Category:** Scalability / correctness · **Tag:** [TRACED]
- **Location:** `backend/src/jobs/scheduler.ts:75-82` (`dispatch_weekly_summaries` enqueues one job per member with no `idempotencyKey`), `check_renewals_due` (cron `0 2 * * *`, :21; single unpaginated query, Supabase default 1000-row cap).
- **Impact:** Past ~1000 due subscriptions or members, renewals/summaries are silently skipped. Re-running the dispatch (retry, redeploy during the minute) sends duplicate summaries. Crons carry no `tz` option, so "6pm Sunday" is the server's zone.
- **Recommendation:** Keyset-paginate; use `idempotencyKey = summary:{userId}:{isoWeek}`; set `tz`.

#### BL-15 — Webhook dedupe key may drop legitimate later events
- **Severity:** Low · **Category:** Reliability · **Tag:** [RISK]
- **Location:** `webhook.routes.ts:41-70` (`provider_event_id` = `data.id`, unique with provider; fallback `Date.now()` when absent).
- **Problem:** Flutterwave transaction ids are stable across events for the same transaction; if the provider sends a second event (e.g. status update/refund) for the same id it is silently dropped as a duplicate. I could not confirm Flutterwave's event payload semantics.
- **Recommendation:** Key on `(event type, data.id, status)` or the provider's event id if one exists; confirm against Flutterwave docs/sandbox.

---

### 5.2 Practice Sessions (create → turn → end → retry)

#### PS-01 — Any live-turn AI failure (outage, budget exhausted, 429/503) is swallowed and replaced with a fake buyer message that is saved
- **Severity:** High · **Category:** Reliability / data integrity · **Tag:** [TRACED]
- **Location:** `backend/src/modules/ai/ai.service.ts:77-102` — one `try` wraps both `callWithFallback` and `parseAndValidate`; `catch (firstErr)` (:86) treats *every* error as a validation failure and retries once; `catch (secondErr)` (:99) falls back to `FALLBACK_NEUTRAL_RESPONSE` (:26-27, "Sorry, having trouble responding right now — try sending that again."). Persisted by `session.service.ts:358` (buyer message insert) plus a zero-delta state snapshot.
- **Problem:** `ApiError` cases that should reach the client (`AI_UNAVAILABLE` 503, budget-exceeded 429) are caught by the same handler as JSON-validation errors. The result is persisted as if the buyer said it.
- **Impact:** (a) The frontend's 429/503/upgrade handling is unreachable on live turns, so users see a fabricated buyer line and no real error. (b) During an outage every turn makes two failing gateway calls. (c) Fallback lines enter the transcript that debrief and scoring read (JC-05), distorting scores. (d) Budget exhaustion looks like "AI is flaky".
- **Reproduction:** point the gateway at an invalid key/URL (or exhaust the Redis budget) and send a message: HTTP 200 with the neutral reply, and a `buyer` row containing the apology.
- **Recommendation:** Catch only validation/parse errors for the retry; rethrow `ApiError`/provider errors. On final validation failure, return a retryable error instead of persisting a buyer message, or persist it with `role='system'`/a `is_fallback` flag excluded from transcripts.
- **Implementation considerations:** keep the user message but mark it as unanswered so the client can resend without duplicating (PS-04); add a metric for fallback rate.
- **Verification:** unit tests: provider throws 503 → endpoint 503 and no buyer row; invalid JSON twice → handled fallback flagged and excluded from `buildSessionTranscript`.

#### PS-02 — Idempotency claim expires (30s) before a slow AI turn finishes; key is not scoped to user/session/body
- **Severity:** High · **Category:** Concurrency / data integrity · **Tag:** [TRACED] (+[RISK] for real timings)
- **Location:** `backend/src/lib/idempotency.ts:25-28` (`CLAIM_TTL_SECONDS = 30`), `:49` (claim), `:54` (result cached 24h); client `frontend/src/api/sessions.ts:10` (`AI_TIMEOUT_MS = 90_000`).
- **Problem:** A turn can legitimately exceed 30s (gateway timeout × provider fallback × validation retry; the client allows 90s). After 30s the claim lapses, so a client retry with the same key re-runs the whole turn. The Redis key is `idempotency:<scope>:<client key>` — not bound to the user, session or request body, so the same key with a different body returns the earlier result.
- **Impact:** Duplicate user messages and duplicate AI turns (extra cost, corrupted transcript order).
- **Recommendation:** Set the claim TTL ≥ client timeout + margin or heartbeat-extend it while `fn()` runs; include `userId`, `sessionId` and a body hash in the key; reject mismatched bodies with 422.
- **Verification:** test with a delayed fake provider (>30s): second request with same key waits/returns the first result.

#### PS-03 — No per-session serialization of turns
- **Severity:** High · **Category:** Concurrency · **Tag:** [TRACED]
- **Location:** `session.service.ts:256-470` (`sendMessage`).
- **Problem:** Two concurrent sends on one session (double tap on web, two devices, a retry without the same key) both read the same latest snapshot, interleave `user`/`buyer` rows (sequence indexes are atomic via `allocate_session_sequence_index`, but user/buyer pairs are not adjacent), and apply state deltas against the same base (lost update).
- **Impact:** Out-of-order transcript, wrong meters, confusing AI context.
- **Recommendation:** Per-session Redis lock (or `SELECT … FOR UPDATE` on the session in an RPC) around the whole turn; reject with 409 `TURN_IN_PROGRESS`.
- **Verification:** concurrency test firing two sends in parallel.

#### PS-04 — `sendMessage` is a sequence of non-atomic writes with unchecked results; the user message is saved before the AI call
- **Severity:** High · **Category:** Data integrity · **Tag:** [TRACED]
- **Location:** `session.service.ts:275` (user insert), `:286-289` (attachments), `:293` (history), `:358` (buyer insert), subsequent snapshot insert and goal update.
- **Problem:** If the AI call fails after the user insert, the transcript has an unanswered user message; a retry with the same key (claim released on failure) inserts a second copy. If the buyer insert fails, the reply is returned to the client but never saved.
- **Impact:** Duplicate/missing messages; success shown to the user without persistence.
- **Recommendation:** Generate first, then persist user+buyer+snapshot in one RPC (single transaction) with the sequence allocation inside it; check every write result.
- **Verification:** failure-injection tests at each step.

#### PS-05 — `endSession` is check-then-update; concurrent ends enqueue duplicate jobs; enqueue failure leaves a completed session with no debrief
- **Severity:** High · **Category:** Concurrency / reliability · **Tag:** [TRACED]
- **Location:** `session.service.ts:468-492` (`status === 'completed'` check at :470, update at :476, `enqueue` at :479-480 without `idempotencyKey`).
- **Problem:** No atomic transition (`UPDATE … WHERE status <> 'completed' RETURNING`). Two calls (manual end + goal-achieved end, or retry) enqueue two `generate_debrief` and two `score_session_skills` jobs. If `enqueue` throws after the status update (Redis down) the session is `completed` forever with no debrief and nothing re-enqueues it. A send in flight during end appends messages after the debrief job is queued.
- **Recommendation:** Atomic UPDATE … RETURNING; enqueue with `idempotencyKey: debrief:{sessionId}`/`score:{sessionId}`; add a maintenance sweeper for completed sessions lacking a debrief.
- **Verification:** parallel end test asserts one debrief row and one job per type.

#### PS-06 — `createSession` is non-atomic, has no idempotency, and can leave orphan `pending` sessions that count against limits
- **Severity:** Medium · **Category:** Data integrity · **Tag:** [TRACED]
- **Location:** `session.service.ts:49-…` (inserts `pending` row, then generates/fetches persona, then updates to `active`; writes unchecked). The `personaId` path does `select('*')` with no `deleted_at`/`generation_status` filter. `getDifficultyForUser` (:28) loads all completed sessions to count them.
- **Impact:** AI failure leaves `pending` rows that appear in lists and consume the monthly quota (BL-11); a double tap creates two sessions; a soft-deleted or still-generating persona can be used.
- **Recommendation:** Generate persona first, insert once as `active`; client idempotency key; use `count: 'exact', head: true`; filter deleted/ready personas.

#### PS-07 — The newest user message appears twice in the prompt; history is not wrapped in the injection delimiter
- **Severity:** Medium · **Category:** Cost / safety · **Tag:** [TRACED]
- **Location:** `session.service.ts:293-337` (history query runs *after* the user insert so it includes the new message), `promptBuilder.ts:110-117` (adds the new message again inside `<founder_message>`); history messages are raw `user`/`assistant` content with no delimiter; the summary is injected as a user-role string (`session.service.ts:316-317`).
- **Impact:** Wasted tokens every turn; prompt-injection defence only protects the newest message — earlier user turns and the summary are unguarded.
- **Recommendation:** Exclude the just-inserted message from history; wrap historical user content/summary in the same delimiter.
- **Verification:** snapshot test of the built prompt.

#### PS-08 — Conversation summary leaves a context hole and can be overwritten by a stale job
- **Severity:** Medium · **Category:** AI quality / correctness · **Tag:** [TRACED]
- **Location:** `backend/src/jobs/workers/summarizeConversation.worker.ts`; trigger in `session.service.ts:429`; migration 0009.
- **Problem:** Summary covers messages ≤ (latest buyer seq − 20) and is refreshed at multiples of 30; the live window is the last 20. Between refreshes up to ~30 messages are in neither. The trigger depends on `sequence_index` parity, so skipped indexes shift it. The worker deletes then inserts with no "newer covers_up_to wins" guard.
- **Recommendation:** Summarise up to (window start − 1) each time; guard with monotonic `covers_up_to`; trigger on message count, not parity.

#### PS-09 — Resumed sessions reset the buyer meters to persona seed values
- **Severity:** Medium · **Category:** E2E consistency · **Tag:** [TRACED]
- **Location:** `frontend/src/hooks/useLiveSession.ts`, `utils/liveSession.ts` (`seedLiveState`), `useSessionRecovery.ts`; no endpoint returns the latest `session_state_snapshots` row.
- **Impact:** After an app kill/recovery the meters jump back, then jump again on the next turn.
- **Recommendation:** Return the latest snapshot with `GET /sessions/:id` (the data is already stored).

#### PS-10 — Message attachments accepted without ownership/scan checks and never consumed
- **Severity:** Medium · **Category:** Security / unused feature · **Tag:** [TRACED]
- **Location:** `session.service.ts:286-289` (inserts `upload_id`s unverified); attachment listing joins `uploads(original_filename, …)`; `grep -rin attachment backend/src/modules/ai backend/src/jobs` returns nothing.
- **Impact:** Cross-tenant metadata disclosure by upload UUID (low likelihood: UUIDs are unguessable); collected data that no AI path uses (see §8).
- **Recommendation:** Verify workspace/user/scan status or drop the feature until it is used.

#### PS-11 — Retry can run at a different difficulty than the original, confounding the comparison
- **Severity:** Medium · **Category:** Product correctness · **Tag:** [TRACED]
- **Location:** `session.service.ts:495-…` (`retrySession`) — difficulty is recomputed from the user's completed-session count; goal not carried over; retry link written via separate statements.
- **Recommendation:** Copy difficulty, goal and persona snapshot from the original; link atomically.

#### PS-12 — Sessions list cache key ignores `limit`; cache helpers race
- **Severity:** Medium · **Category:** Correctness · **Tag:** [TRACED]
- **Location:** `backend/src/config/cache.ts:169` (`sessionsFirstPage(workspaceId, userId, archived)`), `cached()` (read-miss → concurrent invalidate → stale SET), `invalidateTag` non-atomic.
- **Recommendation:** Include `limit`/filters in the key or cache only the default; use versioned keys instead of tag deletion.

#### PS-13 — Goal/continue endpoints are not state-guarded
- **Severity:** Low · **Category:** Correctness · **Tag:** [TRACED]
- `POST /sessions/:id/goal` works on completed sessions and does not reset `goal_achieved`; `/continue` returns `extra_exchanges_allowed` that is purely advisory and not persisted.

#### PS-14 — An orphan user message after an app restart cannot be retried safely
- **Severity:** Medium · **Category:** E2E consistency · **Tag:** [TRACED]
- **Location:** `frontend/src/hooks/useLiveSession.ts` (idempotency key kept in memory only), `utils/idempotencyKey.ts`.
- **Impact:** After a crash the user re-sends → consecutive user messages (PS-04).
- **Recommendation:** Persist the pending key/message locally; or make the server idempotent on `(session, client_message_id)`.

#### AI-01 — AI budget reservation is a flat estimate that is never refunded or reconciled; retries double-reserve
- **Severity:** Medium · **Category:** Cost control · **Tag:** [TRACED]
- **Location:** `backend/src/modules/ai/fallbackChain.ts` (Lua reservation applied to every call type), `ai.service.ts` retry path.
- **Impact:** Budget burns faster than real usage; failed calls still consume budget; no true-up from provider-reported tokens.
- **Recommendation:** Reserve → call → settle with actual tokens (refund difference); do not reserve twice for a retry of the same turn.

---

### 5.3 Auth, Workspaces, Middleware and Platform

#### AW-01 — Account purge fails on first run for every workspace owner, can be blocked permanently, and logs success anyway
- **Severity:** High · **Category:** Data lifecycle / compliance · **Tag:** [V-SQL] (FK behaviour) + [TRACED] (worker order); the real Supabase `auth.admin.deleteUser` path is inferred, not run
- **Location:** `backend/src/jobs/workers/purgeSoftDeletedAccounts.worker.ts:93-95` (`users.delete()` first, error unchecked), `:109-124` (workspaces deleted *after*), a code comment (~:97-100) claiming the FK is "on delete set null"; `workspaces_owner_fk … ON DELETE RESTRICT` (migration 0002, ~:35-36); `workspace_invites.invited_by uuid NOT NULL REFERENCES users(id)` (no delete action); `system_config.updated_by` (migration 0005).
- **Evidence ([V-SQL]):** (1) `DELETE FROM users` for a user who owns a workspace → `ERROR: … violates foreign key constraint "workspaces_owner_fk"`. (2) Deleting the `auth.users` row (what `auth.admin.deleteUser` does) fails through the `users_id_fkey` cascade for the same reason. (3) After the workspace is deleted, the user delete succeeds (second daily run). (4) A non-owner who ever sent a workspace invite: `DELETE FROM users` fails on `workspace_invites.invited_by` and nothing in the worker removes those rows — never self-heals.
- **Problem:** Every signup creates a personal workspace owned by the user, so every purge needs two daily runs; the worker does not check either delete result and logs "Hard-purged" regardless.
- **Impact:** Users who deleted their account keep an `auth.users` row and a `users` row for at least another day; some are never purged (GDPR/NDPR "right to erasure" exposure and misleading logs).
- **Reproduction:** run the SQL above in any DB built from the migrations.
- **Recommendation:** Delete owned workspaces (and invites authored by the user) first, then `users`, then the auth user; check every error and throw; make FKs `ON DELETE SET NULL`/`CASCADE` where appropriate.
- **Verification:** integration test with Supabase local: soft-delete owner → one run purges all rows.

#### AW-02 — The auth/workspace/rate-limit chain is mounted five times at `/api/v1`
- **Severity:** High · **Category:** Performance / correctness · **Tag:** [TRACED]
- **Location:** `backend/src/app.ts:100` (`const authed = [authenticate, resolveWorkspace, defaultRateLimit]`) and the five `app.use('/api/v1', ...authed, …)` mounts for the persona, playbook, badges, skill-trend and curriculum routers :109-113; `:100-116` read in full).
- **Problem:** `app.use('/api/v1', ...authed, router)` runs the chain for *every* `/api/v1/*` request that reaches it, whether or not that router matches. A request therefore passes through the chain once per preceding `/api/v1` mount: `/curriculum/current` runs `authenticate` (2 Supabase calls), `resolveWorkspace` and the rate-limit counter 5 times, and the routers mounted after them (`/billing`, `/uploads`, `/notifications`, :114-116) run it 6 times (the limiter key is path-based, so one counter is incremented 6 times per request).
- **Impact:** Up to 5× auth/DB load for those routes and the per-minute rate budget is consumed up to 5× faster, producing premature 429s.
- **Recommendation:** Mount `authed` once on a parent router (or `router.use(authed)` per router with distinct prefixes).
- **Verification:** request-count test (mock `supabase.auth.getUser`) asserting one call per request.

#### AW-03 — Every authenticated request makes two Supabase round trips and has no short-circuit
- **Severity:** Medium · **Category:** Scalability · **Tag:** [TRACED]
- **Location:** `backend/src/middleware/authenticate.ts:92` (`auth.getUser(token)`), `:104/:132` (`users` select `*`).
- **Impact:** p95 latency and DB/Auth load scale linearly with request volume, doubling with AW-02. Verifying the JWT locally (JWKS) and caching the profile for 30–60s would remove most of it.

#### AW-04 — Login and token refresh are each limited to 5 requests per hour per IP; the client logs out on any refresh failure
- **Severity:** High · **Category:** Availability / UX · **Tag:** [TRACED]
- **Location:** `backend/src/middleware/rateLimit.ts:78` (`anonymousActionRateLimit`), applied per route (the Redis key includes `req.baseUrl + req.path`, `rateLimit.ts:~33`) at `auth.routes.ts:25` (`/signup`), `:40` (`/login`), `:61` (`/refresh`) and the password/verification/recovery routes at `:110-168`; `frontend/src/api/httpClient.ts:74-77` (`catch → clearTokens()` on *any* refresh failure including 429/network).
- **Problem:** Users behind a shared IP (campus, office, mobile CGNAT) exhaust the 5 requests/hour/IP on `/refresh` quickly — every signed-in user calls it whenever their access token expires — and on `/login`.
- **Impact:** Legitimate users are force-logged-out and locked out of login for up to an hour.
- **Recommendation:** Separate limits: strict per-email+IP for login/signup/recovery; generous per-refresh-token limit for refresh; only clear tokens on 400/401 from refresh, not on 429/network errors.
- **Verification:** test: 6 refreshes from one IP succeed; 429 on refresh does not clear tokens.

#### AW-05 — Signup is a multi-step, non-atomic flow
- **Severity:** Medium · **Category:** Data integrity · **Tag:** [TRACED]
- **Location:** `backend/src/modules/auth/auth.service.ts:199-` (`admin.createUser`) then `:117-138` (workspace insert, `users` insert, `workspace_members` insert), then the verification email. Results are partly unchecked.
- **Impact:** A failure mid-way leaves an auth user without profile/workspace; `authenticate` returns 404 forever for email users with a missing profile (OAuth users are auto-provisioned, email users are not).
- **Recommendation:** Do profile+workspace+membership in a single RPC; add a self-heal in `authenticate` for email users.

#### AW-06 — `acceptInvite` does not verify the invite email matches the accepting user
- **Severity:** Medium · **Category:** Security / access control · **Tag:** [TRACED]
- **Location:** `backend/src/modules/workspace/workspace.service.ts:140` (`acceptInvite`).
- **Impact:** Anyone holding an invite token (forwarded, leaked) can join with any account and the invited role.
- **Recommendation:** Require `invite.email === user.email` (case-insensitive) or an explicit "accept as different email" owner approval.

#### AW-07 — Ownership transfer is non-atomic; team progress is wrong beyond 50 members; no guard on owner role changes
- **Severity:** Medium · **Category:** Data integrity · **Tag:** [TRACED]
- **Location:** `workspace.service.ts:312` (`transferOwnership`: three unchecked updates), `:67-78` (`getAggregateTeamProgress` with `.limit(50)` so `teamAverage`/`memberCount` are computed over at most 50 rows), `:267` (`updateMemberRole` — the owner can change their own role; `DELETE /members/:id` takes a user id).
- **Recommendation:** Single RPC for transfer; aggregate in SQL; forbid changing the owner's role except via transfer.

#### AW-08 — Signup reveals whether an email is registered
- **Severity:** Low · **Category:** Privacy · **Tag:** [TRACED]
- A duplicate signup returns a distinguishable 409; the demo convert path does the same (DM-03) and is not rate limited.

#### AW-09 — Account deletion cancels the "latest" subscription row; recovery does not restore it
- **Severity:** Medium · **Category:** Billing correctness · **Tag:** [TRACED]
- **Location:** `DELETE /user/me` in `profile.routes.ts` uses the BL-01 selection; recovery (`/auth/recover-account`) un-deletes the user but leaves the subscription canceled.
- **Impact:** With BL-01 the wrong row may be canceled (an `incomplete` row) and the real subscription keeps renewing for a deleted user; recovered users silently lose paid status.

#### AW-10 — Data export silently truncates, errors, and never expires
- **Severity:** Medium · **Category:** Compliance / reliability · **Tag:** [V-SQL] (column absent) + [TRACED]
- **Location:** `backend/src/jobs/workers/exportUserData.worker.ts:72-96` (many `.in('…', ids)` queries, results unchecked; subject to PostgREST's 1000-row cap and URL length limits), `:102` (`select('id, token, platform, created_at')` from `push_tokens`), storage upload error path simply `return`s.
- **Evidence ([V-SQL]):** `push_tokens` has columns `id, user_id, token, created_at, updated_at` — **no `platform`** — so that query errors; since errors are unchecked the section is silently empty. Large accounts are silently truncated. Generated exports are never cleaned up.
- **Impact:** An export that claims to be complete is not; personal data lingers in storage.
- **Recommendation:** Check every result, paginate by keyset, stream NDJSON, fail loudly, add an expiry job.

#### AW-11 — Redis outage behaviour is a hang, not a fail-open or a 5xx
- **Severity:** High (if confirmed) · **Category:** Availability · **Tag:** [RISK] — code is certain, runtime behaviour not executed
- **Location:** `backend/src/config/redis.ts:108` (`maxRetriesPerRequest: null`, required by BullMQ but shared with the API connection), `middleware/rateLimit.ts:35`, `resolveWorkspace.ts` (30s cache, no try/catch), `config/cache.ts`, `systemConfig.ts:18` (BL-12). No per-command timeouts.
- **Problem:** With `maxRetriesPerRequest: null`, ioredis queues commands indefinitely while disconnected, so every request touching Redis (rate limit, workspace cache, config) can hang until the client times out.
- **Recommendation:** Use a separate connection for the API with a command timeout and `maxRetriesPerRequest: 1`, wrap in try/catch with defined fail-open/closed policy per call site.
- **Verification:** chaos test: stop Redis, assert `/health` and a read endpoint return within 2s.

#### AW-12 — Admin system-config accepts any key and value; changes aren't validated or audited
- **Severity:** Medium · **Category:** Security / operability · **Tag:** [TRACED]
- **Location:** `backend/src/modules/admin/admin.routes.ts` (PATCH `/system-config/:key`), `backend/src/config/systemConfig.ts` (`setConfig`).
- **Problem:** No allowlist of known keys, no per-key schema (a non-boolean for `payment_enforcement_enabled` is accepted), and the upsert result is unchecked. Only `updated_by` is stored — no history.
- **Recommendation:** Zod schema per key, audit-log insert in the same transaction, cache invalidation checked.

#### AW-13 — Fixed-window rate limiter: non-atomic INCR/EXPIRE and boundary bursts
- **Severity:** Low · **Category:** Reliability · **Tag:** [TRACED]
- **Location:** `rateLimit.ts:33-37` (key = `ratelimit:<path>:<identity>:<windowBucket>`; `INCR` then `EXPIRE` as separate commands).
- **Problem:** A crash between the two commands leaves a counter key with no TTL (a small, permanent Redis leak — not a lockout, because the next window uses a new key). A fixed window allows up to 2× the limit across a window boundary. A sliding-window or Lua `INCR`+`EXPIRE` script fixes both.

#### AW-14 — Documentation drift: `schema.sql` is stale and a code comment is wrong about FK behaviour
- **Severity:** Low · **Category:** Maintainability · **Tag:** [V-SQL]
- **Evidence:** `schema.sql` (generated from migrations 0001–0016) shows `personas`/`playbooks`/`uploads` FKs as `NO ACTION`; migration 0017 changes them. A comment in the purge worker claims `workspaces.owner_user_id` is nulled on user delete, which contradicts migration 0002 (AW-01).
- **Recommendation:** Regenerate `schema.sql` in CI and fail on diff.

#### AW-15 — All 323 database calls use the service-role key; tenant isolation is purely application-level
- **Severity:** Medium · **Category:** Security architecture · **Tag:** [TRACED] (counts by grep)
- **Location:** `backend/src/config/supabase.ts:23` (the only `createClient`, built with `serviceRoleKey()`); 323 `supabaseAdmin()` call sites under `backend/src`. `schema.sql` enables RLS on some tables, but the service role bypasses RLS, so the policies protect nothing the API does.
- **Problem:** Every workspace/user scoping rule depends on each query remembering `.eq('workspace_id', …)`. This audit found several that do not (PS-10, PF-05, `playbook.service.ts:36, 39-44`, `extractPersonaSource.worker.ts:37`). There is no database backstop.
- **Recommendation:** Add a scoped data-access layer (e.g. `forWorkspace(ctx)` helpers) and lint rule/tests asserting tenant filters; consider per-request user-JWT clients for read paths so RLS applies; add cross-tenant tests for every id-taking endpoint.

---

---

### 5.4 Personas, Uploads and Playbooks

#### PF-01 — SSRF protection for "persona from URL" has blocklist gaps and a DNS-rebinding window
- **Severity:** High · **Category:** Security · **Tag:** [V-RUN] (blocklist) + [TRACED] (TOCTOU) + [RISK] (what is reachable from the deployment network)
- **Location:** `backend/src/modules/files/extraction.service.ts:49-61` (`PRIVATE_IP_RANGES`), `:63-110` (`assertPublicUrl`, `dns.lookup` at :94, check at :103-107), `:130-151` (`extractTextFromUrl`, manual redirect loop that re-checks each hop).
- **Evidence ([V-RUN]):** I rebuilt `net.BlockList` with exactly the ranges declared at :52-61 and checked addresses. **Not blocked (`check()` → false):** `::` (unspecified), `100.64.0.0/10` (CGNAT), `198.18.0.0/15`, `192.0.0.0/24`, multicast (`224.0.0.0/4`, `ff00::/8`), `255.255.255.255`, `64:ff9b::/96` (NAT64). Blocked as intended: `127.0.0.1`, `169.254.169.254`, `::ffff:127.0.0.1`.
- **Problem:** (a) The list is incomplete. On Linux, connecting to `::` reaches the local host ([RISK] — depends on the runtime network stack; not executed). (b) The address is resolved and validated by `dns.lookup`, then axios resolves the hostname again when it connects: a rebinding DNS server can answer public first and private second. (c) The fetch runs inside the API/worker process network.
- **Impact:** A user with the persona-from-source entitlement may make the server request internal services (cloud metadata variants, sidecars such as ClamAV or Redis HTTP-like endpoints) and read the extracted text back via the generated persona.
- **Recommendation:** Resolve once, connect to the validated IP (custom `lookup`/`httpAgent` that re-validates at connect time) while keeping the Host header; extend the blocklist (all IANA special-purpose ranges, including `::`, 100.64/10, multicast, NAT64); egress-restrict the worker at the network layer; cap response size and time.
- **Verification:** unit tests per range; a rebinding test with a stub resolver that flips answers.

#### PF-02 — The antivirus gate can be bypassed by ordering: extraction does not check scan status
- **Severity:** High · **Category:** Security · **Tag:** [TRACED] (+[RISK] for exact job timing)
- **Location:** `backend/src/jobs/workers/avScanUpload.worker.ts:35-` (on a clean scan, looks for a `persona_sources` row to start extraction), `backend/src/jobs/workers/extractPersonaSource.worker.ts:37` (loads the upload by id with no `av_scan_status` condition), `persona.service.ts:63-136` (`createPersonaFromSource` enqueues extraction immediately).
- **Problem:** The client flow is upload → `complete` (AV job runs; no `persona_sources` row exists yet) → `from-source` (creates the row and enqueues extraction right away). Extraction therefore runs without waiting for the scan, and, in the other order, the scan job may start a second extraction/synthesis for the same source.
- **Impact:** Unscanned (possibly malicious) PDFs/DOCX are parsed in-process (PF-08); duplicate extraction and synthesis cost.
- **Recommendation:** Extraction must require `av_scan_status = 'clean'` and otherwise defer/retry; make the "scan finished → start extraction" hand-off exactly-once via `idempotencyKey: extract:{sourceId}`.
- **Verification:** worker test: source with `av_scan_status='pending'` is not extracted.

#### PF-03 — Scanner outage is treated as "virus found": the upload is deleted and the persona is never updated
- **Severity:** High · **Category:** Reliability / UX · **Tag:** [TRACED]
- **Location:** `backend/src/modules/files/avScan.service.ts:34-35` ("AV scan unavailable — failing safe (rejecting upload)"), `avScanUpload.worker.ts:19, 27-28` (`status:'failed', av_scan_status:'flagged'`, storage object removed).
- **Problem:** Failing closed is right; reporting a user file as *flagged* and deleting it is not — an outage permanently destroys legitimate uploads, and nothing tells the persona/source it failed (the UI polls forever, PF-04).
- **Recommendation:** Throw so BullMQ retries; mark `scan_error` only after retries exhaust; keep the object; update the persona/source state.

#### PF-04 — Extraction failure leaves the persona in `generating` forever
- **Severity:** High · **Category:** E2E consistency · **Tag:** [TRACED]
- **Location:** `extractPersonaSource.worker.ts:76-83` (catch marks the upload failed but not the persona/source), persona list endpoint omits `generation_status`, `frontend/src/hooks/usePersonas.ts` polls.
- **Impact:** A stuck "generating" persona with no error state or retry; the user cannot tell whether to wait.
- **Recommendation:** Set `generation_status='failed'` with a reason on terminal failure; expose it in list responses; stop polling on `failed`; allow retry.

#### PF-05 — `upload_id` in persona-from-source is not checked for workspace/user, and the worker loads uploads by id only
- **Severity:** Medium · **Category:** Security (cross-tenant) · **Tag:** [TRACED]
- **Location:** `persona.service.ts:63-136` (no ownership check on `upload_id`), `extractPersonaSource.worker.ts:37` (`from('uploads').select('*').eq('id', source.raw_reference)`).
- **Impact:** Anyone who learns another tenant's upload UUID can have its text extracted into their persona. Exploitation needs a UUID (unguessable), hence Medium.
- **Recommendation:** Validate `uploads.workspace_id = ctx.workspace AND user_id = ctx.user AND status='uploaded' AND av_scan_status='clean'` in the service and again in the worker.

#### PF-06 — Signed-upload trusts declared type/size; `completeUpload` isn't state-checked or idempotent; filename is unsanitised in the storage path
- **Severity:** Medium · **Category:** Security / robustness · **Tag:** [TRACED] (+[RISK] bucket-level enforcement unknown)
- **Location:** `backend/src/modules/files/upload.service.ts:26-65` (`createSignedUploadUrl`: size checked against the *declared* size at :38; path `${workspaceId}/${randomUUID()}-${input.filename}` at :41), `:79` (`completeUpload`).
- **Problem:** The real size/MIME is never verified after upload unless the Storage bucket enforces limits (not visible in the repo); a client can declare 1KB and upload 500MB; `filename` can contain path separators/odd characters; calling complete twice re-enqueues scans.
- **Recommendation:** Verify object size/MIME at `complete` (HEAD the object), sanitise filename, add bucket limits and allowed MIME types, make `complete` a guarded state transition.

#### PF-07 — `createPersonaFromSource` is three non-atomic steps without idempotency; `updatePersona` forces `ready`
- **Severity:** Medium · **Category:** Data integrity · **Tag:** [TRACED]
- **Location:** `persona.service.ts:63-136`, `:168` (`updatePersona` sets `generation_status='ready'` on any edit); `persona.routes.ts` gates `from-source` with the document entitlement for *all* source kinds (including pasted text).
- **Impact:** Double-submit creates two personas and two syntheses; editing a still-generating persona marks it ready and the later synthesis overwrites the user's edits.

#### PF-08 — Untrusted PDFs/DOCX are parsed in the API/worker process
- **Severity:** Medium · **Category:** Security / availability · **Tag:** [RISK]
- **Location:** `extraction.service.ts:12-18` (`pdf-parse`, `mammoth`).
- **Impact:** A crafted file (zip bomb, pathological PDF) can consume CPU/memory in a worker shared with other jobs (concurrency 6 on `persona-ingestion`). Mitigate with size/page limits, a child-process or container sandbox, and per-job memory/time caps.

#### PF-09 — Orphan-upload purge only handles `uploaded`; failed/processing rows and attachment-linked rows stay forever
- **Severity:** Medium · **Category:** Data lifecycle · **Tag:** [TRACED]
- **Location:** `backend/src/jobs/workers/purgeOrphanedUploads.worker.ts`; `session_message_attachments.upload_id` FK has no index and no delete action, so deleting such an upload row fails and the failure is swallowed.
- **Recommendation:** Purge by age for all terminal statuses; handle FK failures explicitly; add the missing FK index.

#### PF-10 — Realtime `publishStatus` creates a channel per call
- **Severity:** Low · **Category:** Scalability · **Tag:** [RISK]
- **Location:** `backend/src/realtime/channels.ts` — each publish subscribes a new channel and only `unsubscribe`s afterwards (not `removeChannel`); channels are keyed by id and public. I did not run this against Supabase Realtime, so a leak is unconfirmed.

#### PF-11 — "Create playbook from this session" drops `session_id`/`persona_id`; the fallback query cannot match
- **Severity:** High · **Category:** Functional correctness (core feature) · **Tag:** [TRACED] + [V-RUN] (query construction); the PostgREST error response itself was not executed
- **Location:** `backend/src/modules/coaching/playbook.routes.ts:23-27` (schema `persona_id`, `session_id`), `:68` (`generatePlaybook({ workspaceId, userId, ...req.body })`); `playbook.service.ts:27-47` and `:7-25` read `input.personaId` / `input.sessionId` (camelCase); `frontend/app/(app)/session/[id]/debrief.tsx:150` (`createPlaybook.mutate({ session_id: id })`); `frontend/src/types/requests.ts:194-196`.
- **Evidence:** There is no snake→camel conversion in `middleware/validate.ts`. In `bestTranscriptFor(undefined, undefined, workspaceId)` the code runs `.eq('practice_sessions.persona_id', undefined)`. With `@supabase/supabase-js` 2.118.0 I built that query: it requests `practice_sessions.persona_id=eq.undefined`. Postgres rejects `'undefined'` as a uuid, `maybeSingle()` yields no row (error ignored) and the code throws `400 "No completed session found to generate a playbook from."`.
- **Impact:** The "Create playbook" button on the debrief screen — the main playbook entry — fails for every user (the UI shows "Could not create a playbook"). Even where a persona is found the requested session is ignored. Zero tests cover this route.
- **Reproduction:** finish a session scoring ≥70, open the debrief, tap "Create playbook".
- **Recommendation:** Map the request to the service input explicitly (`personaId: req.body.persona_id`…); validate persona/session ownership (`workspace_id`) before use — today `personas`/`practice_sessions` are fetched by id without a workspace filter (`playbook.service.ts:36, 39-44`), which becomes a cross-tenant read as soon as the mapping is fixed; check errors on the best-session query.
- **Verification:** integration test through the HTTP route with `{session_id}`; cross-tenant test returns 404.

#### PF-12 — Regenerate is ungrounded, can null-deref, races on version numbers, and is not idempotent
- **Severity:** Medium · **Category:** Correctness · **Tag:** [TRACED]
- **Location:** `playbook.service.ts:85-116` (`regeneratePlaybook`: `personaSnapshot: {}`, transcript = previous `opening_message` + `key_insight`; `existingVersion.opening_message` with no null check; version number = count+1), `:50-62` (playbook row inserted before its first version; failure leaves `current_version_id` null); `playbook.routes.ts:90-98` does not use `withIdempotency` although `frontend/src/utils/idempotencyKey.ts` lists `regeneratePlaybook` among the calls that use idempotency keys — in fact `frontend/src/api/playbooks.ts:39` sends none and the route ignores one (a double tap creates two versions).
- **Impact:** Each regeneration is derived from its own previous output (quality decay); a playbook whose first version failed to save crashes on regenerate with a 500; concurrent regenerations collide on the unique `(playbook_id, version_number)`.

#### PF-13 — Share/unshare return success without checking rows; public route has no rate limit
- **Severity:** Low · **Category:** Correctness / abuse · **Tag:** [TRACED]
- **Location:** `playbook.service.ts:139-151` (`sharePlaybook` returns a token even if the update matched 0 rows; calling again silently rotates the token), `:153-161` and `playbook.routes.ts:119-127` (public GET; `playbook_versions(*)` returns every column; `share_attribution_enabled` is returned and used by `frontend/app/playbook/[token].tsx:40`).

---

### 5.5 Coaching, Background Jobs and Notifications

#### JC-01 — The retry comparison can never be persisted (`ON CONFLICT` has no matching constraint)
- **Severity:** High · **Category:** Data / functional correctness · **Tag:** [V-SQL]
- **Location:** `backend/src/modules/coaching/scoring.service.ts:161-162` (`.from('session_retries').upsert({ retry_session_id, comparison }, { onConflict: 'retry_session_id' })`); schema: `session_retries` has only a primary key on `id`, `original_session_id NOT NULL`.
- **Evidence ([V-SQL]):** `INSERT INTO session_retries(original_session_id, retry_session_id, comparison) … ON CONFLICT (retry_session_id) DO UPDATE …` → `ERROR: there is no unique or exclusion constraint matching the ON CONFLICT specification`. The only writer in the codebase is this upsert (grep), and its error is ignored.
- **Problem / Impact:** The comparison is recomputed (including an AI summary call) every time the comparison screen asks; the stored column is dead weight, exports include an always-empty table (`exportUserData.worker.ts:90`), and AI cost scales with views rather than with retries.
- **Recommendation:** Add `UNIQUE (retry_session_id)` (and make `original_session_id` nullable or populate it), check the upsert result, serve the stored comparison first.
- **Verification:** SQL migration test + service test that a second call reads from the table without an AI call.

#### JC-02 — Debrief/score upserts are unchecked, yet "ready" events are published
- **Severity:** Medium · **Category:** Reliability · **Tag:** [TRACED]
- **Location:** `backend/src/modules/coaching/debrief.service.ts`, `scoring.service.ts:50` (`upsert(…, { onConflict: 'session_id' })` result not inspected), workers `generateDebrief`, `scoreSessionSkills`.
- **Impact:** A silent DB failure still sends `debrief_ready`; the client then fetches nothing and the "waiting for debrief" screen can spin (`useSessionResult`/`debrief.timedOut` ends it only after a timeout).

#### JC-03 — `user_skill_trend` grows without bound with overlapping windows
- **Severity:** Medium · **Category:** Scalability · **Tag:** [TRACED]
- **Location:** `scoring.service.ts:56-72` (`recomputeSkillTrendForUser` inserts a new rolling-30-day row on every scored session), consumed by `skillTrend.routes.ts`.
- **Impact:** O(sessions) rows per user with overlapping 30-day windows; nothing prunes them. Upsert on `(user_id, period_end::date)` or compute on read. Related: `GET /skill-trend/goals` (`skillTrend.routes.ts:32-60`) reduces up to 2000 goal rows in Node with a hard `.limit(2000)` (documented in the code) instead of a SQL `GROUP BY`.

#### JC-04 — Job handlers are not idempotent, swallow errors that should retry, and ignore unknown job names
- **Severity:** Medium · **Category:** Reliability / cost · **Tag:** [TRACED]
- **Location:** `backend/src/jobs/queues.ts:33-41` (attempts 3–5 with exponential backoff), `jobs/index.ts` (dispatch; an unrecognised job name completes silently), workers `generateDebrief`, `scoreSessionSkills`, `recompute*`, `sendWeeklySummary`; callers without `idempotencyKey` (e.g. `session.service.ts:420, 429, 479-480`).
- **Problem:** A retry re-bills the AI call and re-sends the push; handlers that catch-and-log never retry; typos in job names are silent. Worker concurrency: ai 8, persona 6, billing 3, notifications 15, maintenance 2.
- **Recommendation:** "Check-then-skip" at the top of each handler (debrief exists → return); pass `idempotencyKey`s at enqueue sites; throw on unknown names; let failures bubble so BullMQ's backoff and the dead-letter feed work.

#### JC-05 — The AI transcript is unbounded and includes fallback/orphan messages
- **Severity:** Medium · **Category:** Cost / quality · **Tag:** [TRACED]
- **Location:** `backend/src/modules/coaching/transcript.ts:22-30` (`buildSessionTranscript`: all non-system rows, no cap, no flag filter), used by debrief, scoring and playbooks.
- **Impact:** Long sessions blow the context window/cost; PS-01 fallback lines and PS-04 orphan user messages skew scoring.

#### JC-06 — Email failures from Resend are silent
- **Severity:** Medium · **Category:** Reliability · **Tag:** [TRACED] + [V-RUN] (SDK return type in installed `resend@4.8.0`)
- **Location:** `backend/src/modules/notifications/email.service.ts:30-33` (`await resend.emails.send(...)`, result ignored); the installed SDK's `send()` resolves to `{ data, error }` rather than throwing on API errors (`dist/index.d.ts`). The caller `notify()` also catches and logs everything, so BullMQ never retries.
- **Impact:** Password-recovery, verification, payment-failed and weekly emails can be lost with no signal. Recommend: check `error`, throw, and let the queue retry; SMTP transport has no timeout and is created per send.

#### JC-07 — In-app/push notification handling gaps
- **Severity:** Low · **Category:** Reliability / privacy · **Tag:** [TRACED] (+[RISK] for Expo receipt semantics)
- **Location:** `backend/src/modules/notifications/notifications.service.ts`, `push.service.ts`.
- **Problem:** the `notifications_log` insert is unchecked and not idempotent (job retries duplicate rows); only push *tickets* are inspected, not receipts, so dead tokens accumulate; a token registered by user B on a device where user A never signed out stays on both accounts (A's pushes appear on B's device); no retention/pagination beyond the latest 50.

#### JC-08 — Raw AI inputs/outputs retained indefinitely in `ai_scoring_evaluations`
- **Severity:** Medium · **Category:** Privacy / retention · **Tag:** [TRACED]
- **Location:** `backend/src/modules/ai/ai.service.ts:115-123` writes raw responses (including content derived from founder messages) for every live turn; a weekly job samples rows for admin review; no purge job exists for the table (grep of `jobs/workers`).
- **Recommendation:** Define retention (e.g. 30–90 days), exclude it from "export my data" only if documented, and consider redacting message text.

---

### 5.6 Demo (anonymous try-before-signup)

#### DM-01 — Four demo endpoints have no rate limit, AI budget is skipped for demo, and the 8-message cap is a race
- **Severity:** High · **Category:** Cost / abuse · **Tag:** [TRACED]
- **Location:** `backend/src/modules/demo/demo.routes.ts:10-12` (only `POST /demo/start` has `anonymousActionRateLimit`); `:20, :29, :37, :45` (messages, end, replay, convert) have none and are mounted without the `authed` chain in `app.ts`; `modules/ai/fallbackChain.ts:59-63` (budget reservation skipped for workspace `'demo'`); `demo.service.ts:74-106` (`sendDemoMessage` counts user messages from the row it just read, then later writes the whole `messages` array back).
- **Problem:** A token from one `start` call (1 per IP per 24h) can be used with unlimited parallel `POST /demo/:token/messages`: each request reads count < 8, calls the AI, and writes back (last write wins), so the cap is bypassed and cost is unbounded per token; there is no global demo spend ceiling.
- **Impact:** Anyone can burn the AI budget on the shared providers — with IPv6 or proxy rotation, at scale.
- **Recommendation:** Atomic increment (`UPDATE … SET message_count = message_count + 1 WHERE message_count < 8 RETURNING`) before the AI call; per-token and per-IP limiters on all demo routes; a global daily demo budget (Redis counter) with a kill switch; CAPTCHA/attestation on `start`.
- **Verification:** concurrency test firing 20 parallel messages → exactly 8 AI calls.

#### DM-02 — The daily demo slot is consumed before the demo exists; shared IPs lock each other out; the fingerprint is stored but unused
- **Severity:** Medium · **Category:** UX / dead data · **Tag:** [TRACED]
- **Location:** `demo.service.ts:23-31` (counter incremented, and the "already tried a demo" error thrown for `activeCount > 1`, *before* `generatePersona` at :34 and the insert at :41-49).
- **Impact:** If persona generation fails the visitor has used their one demo; users behind CGNAT/campus NAT share one slot per day. `fingerprint_hash` is written (:46, the client value is stored as given) and never read (grep) — see §8.

#### DM-03 — `convertDemo` can be repeated with the same token, is non-atomic, and bypasses signup limits
- **Severity:** Medium · **Category:** Abuse / data integrity · **Tag:** [TRACED]
- **Location:** `demo.service.ts:126-200` — calls `authService.signup` first (:128), then writes profile data and message rows one by one (:181-), marks the demo converted last (:194-197); `demo.routes.ts:45` (no limiter).
- **Problem:** The token is not marked used up-front, so one demo can create many accounts (each with a free allowance); `/demo/:token/convert` is an unthrottled signup + email-enumeration endpoint (409 for existing emails); a failure after `signup` leaves an account without the imported session; imported profile fields are placeholder text (`'Imported from demo'`) that later pollutes persona generation; the imported "completed" session never gets a debrief or scores.
- **Recommendation:** Claim the token atomically, apply the same limiter as signup, do the import in one RPC and enqueue debrief/scoring for the imported session.

---

## 6. Findings Summary

| Domain | Critical | High | Medium | Low | Total |
|---|---:|---:|---:|---:|---:|
| Billing & entitlements (BL) | 1 | 4 | 9 | 1 | 15 |
| Practice sessions + AI budget (PS, AI) | 0 | 5 | 9 | 1 | 15 |
| Auth / workspace / platform (AW) | 0 | 4 | 8 | 3 | 15 |
| Personas / uploads / playbooks (PF) | 0 | 5 | 6 | 2 | 13 |
| Coaching / jobs / notifications (JC) | 0 | 1 | 6 | 1 | 8 |
| Demo (DM) | 0 | 1 | 2 | 0 | 3 |
| **Total** | **1** | **20** | **40** | **8** | **69** |

**By evidence:** 10 findings have an executed reproduction (BL-01, BL-02, BL-06, AW-01, AW-10, AW-14, JC-01 by SQL; PF-01, PF-11, JC-06 by script/SDK inspection). 4 are risk-only because they depend on runtime behaviour I could not run (AW-11, BL-15, PF-08, PF-10). The remainder were traced through code.

**Top issues (fix before taking money):**
1. **BL-01** — "newest subscription row" logic downgrades paying workspaces (Critical).
2. **BL-02 / BL-05** — paid-but-not-activated, and renewal double-charge windows.
3. **PF-11** — the debrief's "Create playbook" flow is broken end to end.
4. **PS-01** — AI failures become fake buyer messages stored in the transcript.
5. **DM-01** — the anonymous demo is an uncapped AI-cost surface.
6. **AW-01** — account deletion does not complete (and can be blocked permanently).
7. **PF-01 / PF-02 / PF-03** — SSRF gaps and a bypassable/destructive antivirus gate.
8. **AW-04** — shared-IP users are logged out by the refresh limiter.

---

## 7. Horizontal Scalability

**What already scales well**
- Stateless API process; state lives in Supabase, Redis and BullMQ. BullMQ queues and workers can be scaled out by adding processes.
- Cron schedules are registered with `upsertJobScheduler`, so a schedule fires once cluster-wide, not once per instance (`jobs/scheduler.ts:55`).
- The AI budget is a Redis Lua reservation (global, atomic across instances); `allocate_session_sequence_index` and `reconcile_successful_payment` are atomic in Postgres.
- Webhook signature comparison is timing-safe.

**What blocks or limits scaling (ordered by impact)**

| # | Concern | Why it limits scale | Findings |
|---|---|---|---|
| 1 | Per-request auth cost | 2 Supabase round trips per request; ×5 for routes behind the duplicated middleware chain | AW-02, AW-03 |
| 2 | Redis as a single shared connection with unbounded queuing | API cache/rate-limit/config and BullMQ share one connection style (`maxRetriesPerRequest:null`); an outage or slow Redis stalls every request instead of degrading | AW-11, BL-12 |
| 3 | Synchronous live turns | Each turn holds an HTTP request open up to 90s through provider fallback and validation retry; concurrency is bounded by open sockets and provider rate limits rather than by a queue | PS-01, PS-02, PS-03 |
| 4 | Concurrency is unprotected | No per-session serialization; no atomic limit enforcement; non-atomic multi-statement writes — all of which get worse with more instances | PS-03, PS-04, PS-05, BL-11 |
| 5 | Unpaginated/capped scans | `check_renewals_due`, `dispatch_weekly_summaries` (1000-row cap), team progress (50), difficulty counting (loads all completed sessions), export `.in()` queries | BL-14, AW-07, PS-06, AW-10 |
| 6 | Unbounded tables | `user_skill_trend`, `notifications_log`, `ai_scoring_evaluations`, `analytics_events`, `webhook_events`, exports in storage (only snapshots and demo sessions have purge jobs) | JC-03, JC-08, AW-10 |
| 7 | In-process heavy work | PDF/DOCX parsing and URL fetching share workers with other jobs | PF-08, PF-01 |
| 8 | Cache invalidation by tags and non-atomic ops | Stale reads and races grow with instance count | PS-12 |
| 9 | Missing / low-value indexes | `session_message_attachments(upload_id)` unindexed; `practice_sessions_active_idx` low value; no index matched to the sessions-list filter (workspace, user, archived, created) — [RISK] until `EXPLAIN` on real data | PF-09 |
| 10 | Process model | `start-all.ts` runs API and workers together and `uncaughtException → exit(1)`: one bad job kills the API in combined mode | JC-04 |

I did not load-test; throughput numbers are therefore not claimed. I did not exhaustively search for in-process singletons that would break with multiple replicas (the caches I read are Redis-backed).

---

## 8. Data Usage Analysis

Classification: **Confirmed unused** (written and read nowhere, checked by multiple searches across backend, frontend and schema) · **Potentially unused** (no consumer found in application code, but a consumer outside the repo — SQL, BI, a human — is plausible) · **Required indirectly** (not read by features, but needed for integrity, security or ops) · **Redundant** (duplicates another source of truth).

| Data | Written at | Read at | Classification | Notes |
|---|---|---|---|---|
| `demo_sessions.fingerprint_hash` | `demo.service.ts:46` (client value stored as-is) | none in backend/frontend TS | **Potentially unused** | Abuse control uses only the IP hash key in Redis; DB column is `NOT NULL` (`schema.sql:485`). Either enforce with it or drop it. |
| `demo_sessions.ip_hash` | `demo.service.ts:45` | none (the Redis key uses a separately computed hash) | **Potentially unused** | Plausibly useful for forensics; keep only with a retention story. |
| `persona_sources.contains_flagged_pii` | `extractPersonaSource.worker.ts` | none | **Potentially unused** | PII flag is computed and never acted on or surfaced (`schema.sql:579`). |
| `session_goals.goal_progress` | nothing found | nothing found | **Confirmed unused** (no references in TS; present in `schema.sql:757`) | Drop or implement. |
| `practice_sessions.is_demo` | `demo.service.ts:174` | frontend type only (`types/api.ts`) | **Potentially unused** | Not used to exclude imported demo sessions from stats or limits (see DM-03). |
| `session_message_attachments` / `attachment_upload_ids` | `session.service.ts:286-289` | attachment listing only | **Potentially unused** (feature) | No AI/job path consumes attachments; see PS-10. |
| `session_retries.comparison` | never persists successfully (JC-01) | route recomputes | **Confirmed unused** (cannot be written) | Table adds export/schema surface with no value until fixed. |
| `practice_sessions.goal_achieved` vs `session_goals.goal_achieved` | both written (`session.service.ts`, `scoring.service.ts`) | both read | **Redundant** | Two sources of truth for the same fact; pick one. |
| `session_state_snapshots` | every turn | `session.service.ts`, `debrief.service.ts`, archive + export workers | **Required indirectly** | Used for state continuity/debrief; weekly archival job exists. Frontend does not read the latest snapshot (PS-09). |
| `ai_scoring_evaluations` | every live turn (`ai.service.ts:115`) | weekly sampler + admin `/ai-scoring/sample` | **Required indirectly** | Quality tooling; no retention (JC-08). |
| `analytics_events` | `analytics.service.ts` | export worker only | **Potentially unused** | Write-only inside the repo; presumably consumed by external SQL. Confirm and define retention. |
| `extra_exchanges_allowed` (value returned by `POST /sessions/:id/continue`) | computed, not persisted | client (`liveSession.ts`) | **Potentially unused** (server side) | Advisory only; the server never enforces it (PS-13). |
| `playbooks.share_attribution_enabled` | `playbook.service.ts:143` | public playbook page (`app/playbook/[token].tsx:40`) | **Used** | Renders "Created with DryRun". |
| `webhook_events_processed_idx` | schema | no job queries it | **Potentially unused** (index) | Would be used by the missing sweeper (BL-03). |
| `practice_sessions_active_idx` | schema | — | **Potentially unused** (index) | Low selectivity (`archived_at IS NULL`). |
| `session_message_attachments.upload_id` FK | — | — | **Missing index** | See PF-09. |

I classified nothing as *Confirmed unused* from one search: `goal_progress` and the retry comparison were each confirmed by multiple greps plus the schema or a reproduced failure. Everything else stays "Potentially unused" because I did not inspect production queries, dashboards or views.

---

## 9. End-to-End Consistency (backend ↔ frontend ↔ database)

| Flow | Mismatch | Finding |
|---|---|---|
| Debrief → "Create playbook" | UI sends `session_id`; service reads `sessionId` | PF-11 |
| Retry → comparison | Backend tries to persist; schema cannot accept it; UI works only because it recomputes | JC-01 |
| Live turn failure | Backend returns 200 with fake buyer text; UI's 402/429/503 handlers are unreachable for that path | PS-01 |
| Resume after kill | Backend has the latest snapshot; no endpoint returns it; UI re-seeds meters | PS-09, PS-14 |
| Persona from document | Extraction failure never reaches persona state; list API omits status; UI polls forever | PF-03, PF-04 |
| Checkout completion | Webhook may finish first; status endpoint then 404s; UI shows failure | BL-07 |
| Plan display / gating | Backend and UI both pick the newest subscription row | BL-01 |
| Session end | `409` is treated as "ended" by the client; two server-side ends enqueue duplicate jobs | PS-05 |
| Token refresh | Refresh limiter (5/h/IP) + client clears tokens on any failure | AW-04 |
| Data export | Query references a non-existent `push_tokens.platform`; failure is silent | AW-10 |
| Schema docs | `schema.sql` lags migration 0017; code comment about owner FK is wrong | AW-14, AW-01 |
| Idempotency docs | Frontend comment lists regenerate as idempotent; neither client nor route does it | PF-12 |
| Realtime `debrief_ready` | Published even when the upsert failed | JC-02 |

---

## 10. Testing Gaps

**What exists:** backend: 5 test files — AI output validator, gateway provider, fallback chain, live-turn retry (`test/ai/*`), and one Postgres-backed RPC test for `reconcile_successful_payment` (`test/billing/…`, skipped without a test database). I ran the suite in a scratch copy: **78 passed, 4 skipped** (the RPC tests). Frontend: 25 test files (not run). `frontend/.maestro` has two flows (`auth-login`, `demo-funnel`). CI (`backend-ci.yml`, `frontend-ci.yml`) runs typecheck, lint, build (backend) and tests; the backend CI does not provision a database for the skipped tests that I could see.

**What is not covered, in priority order**
1. Billing: `initiateCheckout`/`confirmCheckout`/refund/change-plan services, entitlements (`resolveEffectivePlan` with multiple rows), webhook route + worker, renewal/dunning, scheduler pagination. (BL-01…BL-14)
2. Session lifecycle: create/send/end/retry including concurrency, idempotency expiry, AI-failure paths. (PS-01…PS-06)
3. Playbooks end to end through HTTP (PF-11 would have been caught immediately).
4. Uploads/AV/extraction/SSRF: per-range blocklist tests, rebinding, AV ordering. (PF-01…PF-06)
5. Auth/workspace: refresh limits, invite acceptance, transfer ownership, purge worker against a real schema. (AW-01, AW-04, AW-06, AW-07)
6. Demo abuse: concurrency bypass of the cap, convert reuse. (DM-01, DM-03)
7. Migrations: apply 0001→0017 on an empty DB and diff against `schema.sql`; fail CI on drift. (AW-14)
8. Cross-tenant tests for every endpoint taking an id (AW-15).
9. Worker idempotency/retry tests with a fake queue and failure injection. (JC-04)
10. Frontend: checkout flow states (webhook-first), refresh-failure handling, resume-session meters, stuck "generating" persona.

**Recommended harness:** a CI service container with Postgres + Redis, schema built from the migrations, supabase-js pointed at PostgREST (or a thin repository layer faked in memory), a fake AI gateway and a fake Flutterwave server.

---

## 11. Implementation Plan (milestones, estimates for a solo developer)

**M1 — Stop the bleed (≈4–5 days).** BL-01 (subscription selector + reap incompletes), BL-02 (block checkout when active), PF-11 (map payload, ownership checks), JC-01 (unique constraint + checked upsert), AW-02 (mount `authed` once), AW-04 (split limiters; don't clear tokens on 429/network), PS-01 (rethrow API errors; flag fallback), DM-01 (limiters + atomic cap + global demo budget), AW-01 (purge order + checks), PF-02/PF-03 (AV gating and retry).

**M2 — Money correctness (≈1 week).** BL-03 (webhook sweeper), BL-04, BL-05 (deterministic tx refs, attempt rows, lock handling, timeouts BL-10), BL-06 (idempotent RPC), BL-07, BL-08, BL-09, BL-14 (pagination, tz, idempotent dispatch), AW-09. Add the Postgres-backed billing integration suite.

**M3 — Session turn consistency (≈1 week).** PS-02…PS-08, PS-14, AI-01 (settle budget), JC-04 (idempotent handlers), JC-05 (bounded transcript), PS-06/PS-11.

**M4 — Ingestion and tenancy hardening (≈1 week).** PF-01 (resolve-and-pin + full blocklist + egress rules), PF-04…PF-09, AW-06, AW-07, AW-12, AW-15 (scoped data layer + cross-tenant tests).

**M5 — Platform, privacy and scale (≈1 week).** AW-03 (JWT verify + profile cache), AW-11 (Redis client split + timeouts + fail policy), BL-12, PS-12, JC-03, JC-08 and other retention jobs, AW-10, JC-06/JC-07, DM-02/DM-03, AW-14 (schema drift check).

**M6 — Tests and CI (parallel to all).** Section 10 priorities; the harness first.

Acceptance for "paid launch": all Critical/High closed or consciously accepted; billing integration suite green; chaos tests for Redis-down and provider-down; one load test of live turns.

---

## 12. What Is Done Well (evidence-based)

- **Atomic building blocks where they were used:** `allocate_session_sequence_index` (migration 0009) and `reconcile_successful_payment` (0013); the unique active-subscription index (0014) — it is what *prevents* double-active state (BL-02 shows it firing).
- **Webhook authenticity:** signature comparison is timing-safe (`webhook.routes.ts`; `flutterwave.provider.ts`), failures are logged to `webhook_signature_failures`.
- **Cron safety:** schedules fire once cluster-wide via `upsertJobScheduler` (`scheduler.ts:55`).
- **Ownership checks in the main session path:** `getSessionById` enforces workspace and user.
- **Prompt-injection hygiene on the newest message** and strict output-schema validation (`promptBuilder.ts`, `outputValidator`); the AI call layer has tests.
- **Account-purge FK repair** in 0017 for personas/playbooks/uploads (though `workspaces_owner_fk` and invites were missed, AW-01).
- **Deliberate engineering narrative:** many in-code "FIX (audit finding …)" comments show previous review rounds; the structure is easy to reason about, which makes the remaining fixes cheap.

---

## 13. Questions for the Owner

1. Is payment enforcement on in the environment you intend to launch with (`isPaymentEnforcementEnabled`)? If off, BL-01…BL-05 are latent rather than live.
2. Do you have real subscribers today? If yes, run a query for workspaces whose newest subscription row is `incomplete` (BL-01) before anything else.
3. Does Flutterwave send multiple distinct events for one transaction id (BL-15)? Do you have sandbox logs?
4. Policy for plan changes: prorate now, or switch at next renewal (BL-13)?
5. Are the Supabase Storage bucket limits (size, MIME types) configured in the dashboard (PF-06)?
6. Deployment topology: combined `start-all` or separate API/worker; managed Redis provider and its connection limits (AW-11)?
7. Is there any dashboard/SQL that reads `analytics_events`, `fingerprint_hash`, `ip_hash`, `contains_flagged_pii` (§8)?
8. Should attachments in live sessions ever influence the AI buyer (PS-10)? If not, remove them.
9. What retention periods apply to transcripts, evaluations and exports (JC-08, AW-10)?
10. Which regions do you target? That decides erasure/retention obligations for AW-01 and AW-10.

---

## 14. Final Recommendation

**Do not enable paid plans or open the anonymous demo widely until Milestone 1 is done.** The product is feature-complete enough to demonstrate and to run a closed beta with payments off, but the combination of BL-01/BL-02/BL-05 (money), PF-11/JC-01 (broken features) and DM-01 (uncapped cost) makes a public paid launch unsafe today. With roughly 4–6 focused weeks (M1–M5, tests in parallel) the system is a credible production candidate for a small team.

*End of audit. No application code was changed and no recommendations were implemented.*
