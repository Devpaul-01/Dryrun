# Tests

Run with `npm test` (or `npm run test:watch` while iterating).

## What's covered

Suites are grouped by area. Most business logic is tested twice over: against
a fake Supabase client (fast, asserts call shapes) and, where atomicity or SQL
matters, against a **real Postgres** migrated from empty.

| Folder | Covers | Needs |
|---|---|---|
| `test/ai/` | Output validation (every Zod schema), reject → retry → fallback control flow, the gateway provider, fallback chain and budget, prompt building | nothing |
| `test/auth/` | Signup/authenticate, system config (validated, audited admin writes), workspace RPCs and service, account purge and the purge worker, account deletion vs. billing | Postgres for `purgeAccount`, `systemConfig` and `workspaceRpc` |
| `test/billing/` | `reconcile_successful_payment` and its idempotency, checkout, confirm/webhook paths, Flutterwave provider (timeouts, verify-by-reference), refund state machine, renewals and sweepers, entitlement windows, plan-change policy, subscriptions repo | Postgres for `reconcile*` and `refundStateMachine` |
| `test/practice/` | Session service and the atomic session-turn RPC (sequence allocation, quota) | Postgres for the RPC suite |
| `test/coaching/` | Debrief/scoring/trend/curriculum job handlers, atomic curriculum replacement, playbooks, retry comparisons, retention purges | Postgres for `playbookRpc`, `retentionAndTrendDb` and `sessionRetries` |
| `test/files/` | Upload pipeline and AV-scan outcomes, SSRF-safe fetching and the extraction sandbox, persona-source RPC | Postgres for the RPC suite |
| `test/notifications/` | `notify()` dedupe keys and delivery state, push tickets and receipts | nothing |
| `test/demo/` | Demo session start/convert and its RPC | Postgres for the RPC suite |
| `test/jobs/` | `export_user_data` | nothing |
| `test/lib/` | Rate limiter (sliding window), Redis locks and cache, Redis-outage behaviour, Realtime publishing, the middleware chain | Redis for `rateLimit` and `redisLockAndCache` (the outage suite needs none) |
| `test/security/` | A static guard that every tenant-owned table access is workspace/user-filtered, and cross-tenant read/mutation tests (against the fake client, asserting the filters sent) | nothing |
| `test/idempotency.test.ts` | The claim-based request idempotency primitive | nothing |

Shared fixtures are in `test/helpers/` (`fakeSupabase.ts`, `testDb.ts`,
`testRedis.ts`).

## Running locally

```bash
export TEST_DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:5432/postgres"
export REDIS_TEST_URL="redis://127.0.0.1:6379"
npm test
```

- `TEST_DATABASE_URL` is an *admin* connection string: each database-backed
  suite creates and drops its own database on that server (named by
  `TEST_DB_NAME`, default `dryrun_vitest`), so it needs a role that can create
  databases. If unset it defaults to the local string above — convenient in a
  dev container, but CI must set it explicitly (see `.github/workflows/`).
- `REDIS_TEST_URL` points at any disposable Redis. The suites that need it are
  **skipped** when it is unset, so set it before trusting a green run.
- The AI suites and the fake-Supabase suites need neither.

## Schema drift check

`src/db/schema.sql` is generated from the migrations, not hand-written. After
adding or changing a migration:

```bash
npm run schema:generate   # rewrites src/db/schema.sql (needs TEST_DATABASE_URL)
npm run schema:check      # what CI runs: fails if the committed file is stale
```
