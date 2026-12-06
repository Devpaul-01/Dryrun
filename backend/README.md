# DryRun Backend

API and background-worker backend for DryRun — a sales practice/coaching
platform. Founders practice cold outreach, objection handling, and
negotiation against an AI-generated buyer persona, then get scored coaching
feedback. This is the `backend/` package of the DryRun monorepo; the Expo
(React Native) mobile client lives next to it in `frontend/` (see
[`../frontend/README.md`](../frontend/README.md)).

## Stack

- **Runtime:** Node.js 20+, TypeScript
- **API:** Express
- **Database:** Postgres via Supabase (service-role access; RLS as a
  defense-in-depth layer, not the primary authorization boundary — see
  `config/supabase.ts`)
- **Queues/scheduling:** BullMQ on Redis
- **Cache/locks/rate-limiting:** Redis (`config/redis.ts`, `config/cache.ts`)
- **AI:** all calls via a self-hosted llm-gateway, which does the
  multi-provider fallback (`modules/ai/fallbackChain.ts`,
  `modules/ai/providers/gateway.provider.ts`)
- **Payments:** Flutterwave (behind a provider interface —
  `modules/billing/paymentProvider.interface.ts` — so a second provider is a
  contract implementation, not a rewrite)

## Architecture at a glance

- `app.ts` — Express app, middleware stack, route mounting. `server.ts` boots
  it.
- `modules/*` — one folder per domain (auth, billing, coaching, files,
  practice, workspace, etc.), each with `*.routes.ts` (HTTP layer) and
  `*.service.ts` (business logic + DB access). Routes never touch Supabase
  directly for anything non-trivial; services do.
- `jobs/*` — BullMQ queue definitions, the scheduler (cron-style repeatable
  jobs via BullMQ's Job Scheduler API), and every background worker handler
  under `jobs/workers/`.
- `middleware/*` — the global request pipeline: request ID, security
  headers, rate limiting, auth, workspace resolution, role/entitlement
  gates, validation, route handler, error handler. The exact order is
  documented step-by-step in each middleware file's own header comment.
- `config/*` — typed, centralized environment config, plus the Redis/Supabase/
  cache/logger singletons every other module imports from.
- `src/db/migrations/` — the real, numbered migration history (0001-0033)
  and the actual source of truth for the schema; `src/db/schema.sql` is a
  generated reference snapshot of what they produce (see "Database setup"
  below).

### Three ways to run it

This backend can run as one process or two, depending on how much
operational complexity you want:

| Entrypoint | What it does | When to use it |
|---|---|---|
| `server.ts` | API only | Production at real scale — API and workers scale independently; an AI-queue backlog spike doesn't require redeploying the API. |
| `jobs/index.ts` | Workers only (all 5 queues + the scheduler) | Paired with `server.ts` above for that same independent-scaling setup. |
| `start-all.ts` | API + all workers, one process | Simpler deployments — a single small VM/container, staging, or local dev where running two processes is unnecessary overhead. |

All three are graceful-shutdown aware (drain in-flight HTTP requests or
in-flight jobs before exiting on `SIGTERM`/`SIGINT`) and safe to run as
multiple replicas of the same mode simultaneously — every piece of shared
state (rate limits, caches, distributed locks, the AI budget counter, the
job scheduler) is Redis-backed and safe under concurrent instances, not
in-process memory. See inline comments in `config/redis.ts` and
`jobs/scheduler.ts` for the specific mechanisms.

## Related documentation

- [`../ARCHITECTURE.md`](../ARCHITECTURE.md) — system design and trade-offs
- [`../docs/BACKGROUND_JOBS.md`](../docs/BACKGROUND_JOBS.md) — queues, workers, scheduler, Redis usage
- [`../docs/CONFIGURATION.md`](../docs/CONFIGURATION.md) — every environment variable
- [`src/db/migrations/README.md`](./src/db/migrations/README.md) — applying the schema
- [`test/README.md`](./test/README.md) — running the test suites

## Setup

### 1. Prerequisites

- Node.js 20+
- A Supabase project (Postgres + Auth)
- A Redis instance (local via Docker, or hosted — Upstash, Redis Cloud, etc.)
- A ClamAV daemon reachable from wherever this runs, for the upload
  malware-scan step (`docker run -p 3310:3310 clamav/clamav` works for local
  dev)

### 2. Install and configure

```bash
npm install
cp .env.example .env
# fill in .env — see the file's own comments for what's required vs. optional
```

### 3. Database

Run the migrations in `src/db/migrations/` against your Supabase project's
Postgres database, in numeric order (0001 through 0033) — via `psql`, or
the Supabase CLI's migration workflow. See `src/db/migrations/README.md`
for exact commands and the dependency notes between files. This is the
real, verified source of truth for the schema: every one of these files
has actually been applied in order against a real Postgres 16 instance
end-to-end, not just reviewed by eye.

`src/db/schema.sql` is a generated reference snapshot of the schema these
migrations produce (tables, indexes, RLS policies, triggers — the output
of `pg_dump --schema-only` after applying every migration, see that file's
own header for the regeneration procedure). It's useful for a quick read
of the current schema shape, but is not meant to be run directly in place
of the migrations — running the migrations is what's verified and
documented with per-file dependency notes; the generated snapshot has
neither.

### 4. Supabase Auth configuration

Two things need to be set up in the Supabase dashboard beyond the schema
itself, since they're config, not SQL:

1. **Send Email Hook** (Authentication -> Hooks -> Send Email): register
   this backend's `POST /api/v1/auth/email-hook` endpoint as an HTTPS hook,
   then copy the secret it gives you into `SUPABASE_SEND_EMAIL_HOOK_SECRET`.
   This is what makes password-reset emails actually send — see
   `modules/auth/emailHook.service.ts`'s header comment for exactly why this
   mechanism exists (short version: `admin.createUser()`, which this backend
   needs for server-side signup, never triggers Supabase's own email
   sending — no combination of settings changes that — so signup
   confirmation and password reset each need their own specific mechanism,
   documented in that file).
2. **Google OAuth provider** (Authentication -> Providers -> Google), if you
   want Google sign-in — configure your own Google OAuth client credentials
   there.

### 5. Run it

```bash
npm run dev          # API only, hot-reload
npm run dev:worker   # workers only, hot-reload
npm run dev:all      # combined, hot-reload
```

or, built:

```bash
npm run build
npm start             # API only
npm run start:worker  # workers only
npm run start:all     # combined
```

Health checks: `GET /health` (liveness), `GET /health/ready` (readiness —
checks DB and Redis connectivity), `GET /health/deep` (includes queue
depths).

## Connecting the Expo app

The mobile client is in [`../frontend/`](../frontend/README.md); its
variables are listed in [`../docs/CONFIGURATION.md`](../docs/CONFIGURATION.md#2-mobile-client).
Three things it needs from this backend:

1. **API base URL** — set `EXPO_PUBLIC_API_BASE_URL` in `frontend/.env` to
   wherever this backend is deployed (`http://localhost:3001` for local dev
   against the default `PORT`; a physical device needs an address it can
   reach, not `localhost`). The client appends `/api/v1` itself.
2. **OAuth deep link** — the URL scheme is the `scheme` field in
   `frontend/app.json` (`dryrun`). This backend does not read
   `FRONTEND_URL_MOBILE_SCHEME`; the variable is parsed but unused. Per
   `modules/auth/auth.routes.ts`'s own comment, mobile clients use
   `expo-auth-session` directly against Supabase Auth's OAuth endpoint with
   a platform-computed redirect URI, not this backend's `/auth/google/start`
   route — that route is the *web* OAuth flow's entrypoint only. The client
   therefore also needs `EXPO_PUBLIC_SUPABASE_URL` and
   `EXPO_PUBLIC_SUPABASE_ANON_KEY`.
3. **Push notifications** — set `EXPO_ACCESS_TOKEN` (from your Expo
   project, for sending push notifications via `expo-server-sdk` — see
   `modules/notifications/push.service.ts`). The Expo app registers its
   push token by calling `POST /api/v1/notifications/push-token` once the
   user grants notification permission client-side.

Every other integration point is a normal authenticated REST call — Bearer
JWT from Supabase Auth, `x-workspace-id` header for a user in more than one
workspace (defaults to their current workspace otherwise). See
`middleware/authenticate.ts` and `middleware/resolveWorkspace.ts` for the
exact contract.

## AI providers

Set `GATEWAY_BASE_URL` and `GATEWAY_API_KEY` for the app to function at all
— every AI-dependent feature (live conversation turns, persona generation,
debriefs, scoring, playbooks) goes through
[llm-gateway](https://github.com/Devpaul-01/llm-gateway) via
`modules/ai/fallbackChain.ts`. The gateway picks the provider, walks the
per-call-type model chain (`AI_GATEWAY_LIVE_TURN_MODELS` /
`AI_GATEWAY_DERIVATIVE_MODELS`) and rotates upstream keys; provider API keys
live in the gateway project, not in this app. Image-based persona-source OCR
(`modules/files/extraction.service.ts`) calls the same gateway with a
vision-capable chain (`AI_GATEWAY_VISION_MODELS`). See
[`docs/CONFIGURATION.md`](../docs/CONFIGURATION.md) §1.4.

## Known limitations

Being upfront about where this stands, rather than letting a reviewer
discover it themselves:

- **Tests need real services for the parts that matter.** `npm test`
  runs 45 Vitest files (428 tests): the AI pipeline, billing, auth,
  practice, coaching, files, notifications, the job core, security
  (static tenant-filter guard and cross-tenant tests) and the Redis
  primitives. The database-level suites need a Postgres
  (`TEST_DATABASE_URL`) and the Redis suites a Redis (`REDIS_TEST_URL`);
  see [`test/README.md`](./test/README.md). There are still no
  HTTP-level end-to-end tests of every route, and no load tests.
  CI (`.github/workflows/backend-ci.yml`) runs typecheck, lint, build,
  the tests and `npm run schema:check` on every change.
- **No Dockerfile yet** — the three entrypoints above run directly via
  Node; containerizing them is a natural next step for real deployment.
- **Remaining background-job gaps are documented rather than hidden** — thin worker observability, no per-job timeout and no forced shutdown timeout; see
  [`../docs/BACKGROUND_JOBS.md` §10](../docs/BACKGROUND_JOBS.md#10-known-limitations).
- **Session-goal-achievement and session-comparison are recently added**
  and haven't seen real usage volume yet — the logic is verified by
  compilation and hand-traced simulation, not production traffic.

## Migration history / commit structure

This backend went through a deliberate, staged hardening pass — caching,
cursor pagination, horizontal-scalability fixes, a full authorization audit
across every route in the codebase, and several feature builds — each
staged as its own small, reviewable commit rather than one large diff. If
you're looking at the commit history and wondering why there are ~26
sequential, narrowly-scoped commits with unusually detailed messages: that's
why. It's not scope creep, it's a deliberate choice to make the history
itself readable.
