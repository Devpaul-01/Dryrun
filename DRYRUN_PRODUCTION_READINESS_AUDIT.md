# Dryrun production-readiness audit

| | |
|---|---|
| Repository | `Devpaul-01/Dryrun` |
| Commit tested | `76b79138aa835ebc17edf7ace815aa493c8fcf69` (2026-12-07) |
| Audit dates | 2026-12-10 to 2026-12-11 |
| Method | Real backend, real web frontend, real Postgres/Auth/PostgREST/Redis run locally; 60-test Playwright suite executed end to end; manual API reproduction for every finding |
| Verdict | **NOT READY** at the tested commit; see §16 for the post-fix re-test |

---

## 1. Executive summary

Dryrun is well designed. Authorization, tenancy isolation, rate limiting, idempotency and degraded-mode handling all held up under hostile testing. However, the production build has three independent defects that break the product before a real user reaches the core value:

1. **BUG-001 (CRITICAL): the backend process exits after serving its first real request.** The lockfile resolves `pino-http@11`, which bundles a pino version incompatible with the app's `pino@9`. The logging hook throws, and the global handler calls `process.exit(1)`.
2. **BUG-002 (CRITICAL): login switches the server's shared service-role database client to the logged-in user.** As a result, a brand-new user's first screen after logging in is "Couldn't reach DryRun", every other logged-in user starts getting 403s, and new signups fail with 500.
3. **BUG-003 (CRITICAL): debriefs and skill scores are never generated.** Every background job enqueued with a key containing `:` is rejected by BullMQ, so the session ends and the debrief screen waits forever. Renewal charging and dunning use the same key pattern.

To test anything beyond these blockers, the audit worked around them:
- BUG-001: a compatible `pino-http` was installed in the sandbox only.
- BUG-002: test users were provisioned in an isolated way, with a backend restart around each verification and tokens minted directly from Auth.

With those workarounds, 49 of 60 Playwright tests pass. All 11 failures are genuine application defects, listed in §6–§8. No failure was caused by the test harness.

A demonstration is only safe on a hand-prepared instance with the workarounds applied, and even then the debrief, which is the product's payoff, will not appear. The app is therefore **NOT READY**. The fixes for the three critical bugs are small and well understood (§15), so readiness could change quickly.

## 2. Architecture and tested environment

**Application (as found in the repo)**

| Layer | Technology |
|---|---|
| Backend | Node/Express 4.22 + TypeScript, Zod 4 validation, Helmet, pino/pino-http logging, BullMQ 5.81.5 on Redis, `@supabase/supabase-js` 2.118 (service-role client), Flutterwave billing, OpenAI-compatible AI gateway |
| Frontend | Expo 58 / React Native 0.88 / react-native-web 0.21 with expo-router; the web build stores tokens in `localStorage` |
| Data | Supabase (Postgres + Auth + PostgREST + Storage + Realtime) with RLS policies from `backend/src/db/migrations` |

**Tested environment (sandbox, local only, no production data touched)**

| Component | Version | Notes |
|---|---|---|
| Node.js | 22.23.5 | |
| PostgreSQL | 16.15 | Schema applied from the repo migrations, plus Supabase-style roles |
| PostgREST | 12.2.12 | Official release binary (approved by the owner) |
| Supabase Auth (GoTrue) | v2.177.0 | Official release binary; send-email hook pointed at the backend |
| Redis | 7.0.15 | |
| Gateway | small Node router | Stands in for Kong: `/rest/v1`, `/auth/v1`, CORS |
| AI | local OpenAI-compatible stand-in | Deterministic replies with fault injection (malformed JSON, out-of-range values, 500, 429, slow) |
| Backend | `NODE_ENV=production` | Compiled with `npm run build`, started with `node dist/src/start-all.js` (see BUG-004); `EMAIL_PROVIDER=console`; payment enforcement off, except in the quota test |
| Frontend | Expo web dev server | Port 8081 |
| Browser | Chromium 158.0.8127.107 | Via Playwright 1.63.0 |

**Deviations from a real deployment (disclosed so the results can be judged fairly)**
- **pino-http 10.5.0** was installed with `--no-save` to get past BUG-001. `package.json` and the lockfile are unchanged.
- **Isolation mode** worked around BUG-002 so the rest of the app could be tested. Users were created through the real signup and verify-email API, the backend was restarted around each verification, and tokens were minted with a password grant directly against Auth and injected into the web app's `localStorage`. The **as-shipped** suite (§5) tests the real UI login without any workaround.
- **Redis `ratelimit:*` keys** were cleared between provisioning steps. Without this, the suite's own signups would trip the signup limiter. Rate limiting itself is tested separately and works.
- **Supabase Storage and Realtime were not running.** Uploads are covered only at the API-authorization level; realtime falls back to the app's own polling.
- **The AI is a stand-in.** The results say nothing about real model quality, latency or cost.

## 3. Scope

**In scope and executed:**
- Core user journey: welcome → signup → verify → login → onboarding → new session → conversation → end → debrief → history → progress
- Auth validation and abuse
- API authorization: IDOR across users and workspaces, forged tokens, admin, webhooks
- Adversarial input
- Concurrency and races
- Failure injection: AI malformed, outage and slow; network offline; API 500; backend restart; revoked token
- Responsive layouts at 4 viewports
- Security headers and CORS
- Data integrity in Postgres after each scenario
- The repo's existing unit and integration tests

**Out of scope or not executable here:** see §12.

## 4. Journeys tested

| # | Journey | Result |
|---|---|---|
| J1 | Visitor lands on welcome and sees the CTAs; protected routes redirect when logged out | ✅ Pass |
| J2 | Signup with client-side validation (empty, invalid email, weak password, unicode name) | ✅ Pass (UI). Backend returns 500 for a 300-character email (BUG-009) |
| J3 | Duplicate signup | ❌ 500 instead of a clean response (BUG-005) |
| J4 | Login through the real UI (as shipped) | ❌ The first screen is "Couldn't reach DryRun" (BUG-002) |
| J5 | Two users logged in at the same time | ❌ Both get 403 after the second login (BUG-002) |
| J6 | Onboarding (isolation mode) | ✅ Pass |
| J7 | Start session → two exchanges → hard refresh keeps all 4 messages | ✅ Pass |
| J8 | End session → debrief with scores | ❌ The debrief never generates (BUG-003, BUG-007) |
| J9 | History lists the session | ✅ Pass. Multi-word search returns 500 (BUG-006) |
| J10 | Progress reflects the session | ❌ "Complete your first session" after completing one (BUG-003) |
| J11 | Demo ("try before signup") entry | ✅ Pass. Demo `/start` is rate limited |
| J12 | Forgot password gives no enumeration | ✅ Pass |
| J13 | Settings / account screen | ✅ Renders at all viewports |
| J14 | Invalid or revoked token returns the user to welcome/login | ✅ Pass |

## 5. Playwright execution summary

Suite location: `e2e/` (60 tests, 9 spec files). The final full run was on 2026-12-11 using `e2e/run-audit.sh`.

| Phase / file | Tests | Pass | Fail | What it covers |
|---|---:|---:|---:|---|
| `00-smoke` | 7 | 7 | 0 | Welcome, logged-out guards on 5 routes, demo entry |
| `10-auth-ui` | 9 | 7 | 2 | Validation, double-click, enumeration, brute-force limit |
| `20-core-journey` (serial) | 3 | 2 | 1 | Onboarding, live session plus refresh persistence, debrief → history → progress |
| `30-api-authz` | 10 | 9 | 1 | 401s, forged/`alg:none`/payload-swapped JWT, IDOR on 13 endpoints, cross-workspace header, admin, webhooks, CORS |
| `40-api-input` | 7 | 3 | 4 | Instant-setup abuse, message limits, enum validation, pagination junk, rename, 2 MB body |
| `50-concurrency` | 6 | 6 | 0 | Parallel sends, idempotent retry, parallel end, send after end, quota race, delete during send |
| `60-resilience` | 7 | 7 | 0 | AI malformed/outage/slow, offline, dashboard 500, backend restart, revoked token |
| `70-responsive` | 8 | 8 | 0 | 320×568, 412×915, 820×1180, 1440×900; public and authenticated screens |
| `90-as-shipped` | 3 | 0 | 3 | Real UI login with no workaround |
| **Total** | **60** | **49** | **11** | |

**Raw results:** `e2e/reports/isolated/results.json` and `e2e/reports/as-shipped/results.json`.

**Retries and flakiness:** retries were set to 0, and the final run reported 0 flaky tests.
- An earlier full run had 48 passes. The extra failure was the backend-restart resilience test, which failed because of a timing problem in the test (it did not tap "retry").
- After the test was fixed, it passed in 2 standalone runs and in the final run.
- No application assertion was loosened to make a test pass.

**The 11 failing tests and their findings:**

| Test | Assertion that failed | Finding |
|---|---|---|
| `10` backend enforces signup validation | 300-character email local part returns 500 | BUG-009 |
| `10` duplicate signup | Second signup returns 500 | BUG-005 |
| `20` end → debrief → history → progress | 0 debrief rows, 0 score rows; UI spinner; progress empty | BUG-003 / BUG-007 |
| `30` CORS / error leakage | Disallowed origin returns 500 (no leak, wrong status) | BUG-009 |
| `40` instant-setup validation | Whitespace-only fields return 200 | BUG-008 |
| `40` message content | Whitespace-only message returns 200 | BUG-008 |
| `40` pagination/search | `search=%_\` returns 500 | BUG-006 |
| `40` JSON body size | 2 MB body returns 500, not 413 | BUG-009 |
| `90` first UI login | "Couldn't reach DryRun"; API 403 | BUG-002 |
| `90` two users | Alice gets 403 both before and after Bob logs in | BUG-002 |
| `90` signup after a login | 500 "Failed to create user profile." | BUG-002 |

**Traces:** the key failure traces are in `audit-evidence/traces/`. Open one with `npx playwright show-trace audit-evidence/traces/<file>.trace.zip`. Access tokens and refresh tokens from the throwaway local stack were replaced with `<redacted-jwt>`.

**Existing repo test suites**

| Suite | Result |
|---|---|
| Backend vitest, no database | 12 DB-backed files fail in setup (need `TEST_DATABASE_URL`) |
| Backend vitest, with the local Postgres | 43 files passed, 2 skipped; **416 tests passed**, 12 skipped |
| Frontend jest | 27 suites, **99 tests passed** |

These suites are green while BUG-001/002/003 exist, because they fake Supabase auth, BullMQ and pino-http. That is a coverage gap; see §15.

**How to re-run:**
```bash
# with the local stack up (Postgres, Auth, PostgREST, router, Redis, AI stand-in, backend, Expo web)
cd e2e && npm install && SUPABASE_ANON_KEY=<local anon key> ./run-audit.sh
```

## 6. Functional findings

### Summary table

| ID | Finding | Severity | Status | Evidence |
|---|---|---|---|---|
| BUG-001 | Backend process exits after its first non-health request (pino / pino-http version mismatch) | CRITICAL | Confirmed, 100% reproducible | [log](audit-evidence/logs/BUG-001-backend-crash-repro.txt) |
| BUG-002 | Shared service-role client takes the identity of the last user to log in, breaking login, multi-user use and signup | CRITICAL | Confirmed, 100% reproducible (UI and API) | [log](audit-evidence/logs/BUG-002-shared-client-identity-repro.txt), screenshots, 3 traces |
| BUG-003 | Debriefs, skill scores, summaries (and by code, renewals/dunning) are never enqueued: BullMQ rejects job IDs containing `:` | CRITICAL | Confirmed (debrief/score/summary path); renewal/dunning by code inspection | screenshots, trace, DB counts |
| BUG-004 | Documented `npm start`, `start:all`, `start:worker` and `dev` scripts point at files that do not exist | HIGH | Confirmed, 100% reproducible | [log](audit-evidence/logs/BUG-004-start-scripts-broken.txt) |
| BUG-005 | Duplicate signup returns 500 instead of a handled response | MEDIUM | Confirmed, 100% reproducible | trace |
| BUG-006 | Multi-word or special-character history search returns 500 | MEDIUM | Confirmed, 100% reproducible | [log](audit-evidence/logs/BUG-006-session-search-500.txt), trace |
| BUG-007 | ~~Debrief pending screen has no timeout or error state~~ **Withdrawn, see §16** | ~~MEDIUM~~ | Incorrect finding | screenshot |
| BUG-008 | Whitespace-only chat messages and instant-setup fields accepted | MEDIUM | Confirmed, 100% reproducible | 2 traces |
| BUG-009 | 500 instead of 4xx for disallowed CORS origin, malformed JSON, oversized body, very long email | LOW | Confirmed, 100% reproducible | [log](audit-evidence/logs/BUG-009-cors-and-malformed-json-500.txt), 3 traces |
| BUG-010 | "Couldn't reach DryRun — check your connection" shown for authorization (403) errors | LOW | Confirmed | screenshot |
| BUG-011 | Verification email links target `/verify-email?token=` but the web route is `/verify-email/[token]`; `FRONTEND_URL` is overloaded | LOW (potential risk) | Confirmed by code and route check; not exercised with real email | code reference |
| BUG-012 | Home header "Account" button clipped at 320 px width | LOW | Confirmed | screenshot |
| BUG-013 | Form inputs have no accessible names (no label, `aria-label` or `id`) | LOW | Confirmed | DOM check |
| BUG-014 | Live-session hint "Updates after your first message" never updates after messages | LOW | Confirmed | screenshot |
| BUG-015 | "Team progress — avg 0 members" shown on a solo account | LOW | Confirmed | screenshot |

### BUG-001: Backend process exits after its first non-health request
- **Severity:** CRITICAL
- **Affected:** the whole API (every route that is logged by pino-http).
- **Description:** `backend/package-lock.json` resolves `pino-http@11.0.0`, which bundles its own `pino@10.4.0`, while the app creates its logger with `pino@9.14.0`. When a response finishes, pino-http calls `logger[stringifySym]`, a symbol that does not exist on the app's pino 9 logger. The resulting `TypeError` escapes to the `uncaughtException` handler in `src/start-all.ts:110` / `src/server.ts:54`, which calls `process.exit(1)`.
- **Reproduction:**
  1. `cd backend && npm ci && npm run build`.
  2. Start the server: `node dist/src/start-all.js` (see BUG-004 for the path).
  3. `curl /health` → 200 (this route is not logged by pino-http).
  4. `POST /api/v1/auth/login` with any body → the response is delivered.
  5. `curl /health` again → connection refused.
- **Expected:** the server keeps running.
- **Actual:** the process exits about 1 second after the first logged request.
- **Evidence:** [`audit-evidence/logs/BUG-001-backend-crash-repro.txt`](audit-evidence/logs/BUG-001-backend-crash-repro.txt).
- **Console/network:** `TypeError: logger[stringifySym] is not a function at onResFinished (node_modules/pino-http/logger.js:107:56)`. The next request fails with HTTP 000 (connection refused).
- **Root cause:** a transitive major-version mismatch, plus treating a logging failure as fatal.
- **Remediation:**
  - Pin `pino-http` to `^10` (10.5.0 verified working in this audit), or upgrade the app to `pino@10`.
  - Add a smoke test that boots the compiled server and makes two logged requests.
  - Consider not exiting on errors raised from logging hooks.
- **Reproducible:** yes, every time, on a clean `npm ci`.
- **Note:** with a process supervisor the API would restart in a loop and drop in-flight requests and workers. This is not a substitute for the fix.

### BUG-002: Shared service-role client takes the identity of the logged-in user
- **Severity:** CRITICAL
- **Affected:** login, token refresh, email verification, password reset/recovery, signup, every workspace-scoped endpoint, and all users at once.
- **Description:**
  - `config/supabase.ts` creates a single service-role client (`supabaseAdmin()`), which is shared process-wide.
  - Several auth routes call session-establishing methods on that shared client:
    - `auth.routes.ts:54`: `signInWithPassword`
    - `auth.routes.ts:76`: `refreshSession`
    - `auth.service.ts:297, 346`: `verifyOtp`
    - `auth.service.ts:393`: `signInWithPassword`
  - `persistSession: false` still keeps the session in memory. Afterwards the client sends the **user's** JWT instead of the service-role key, so all subsequent server-side queries for **every** request run under RLS as that user.
  - Two database facts turn this into total failure:
    - The `workspace_members_self_workspace` SELECT policy (`migrations/0007_rls_policies.sql:80`) refers to `workspace_members` inside its own `EXISTS` subquery, so Postgres raises `infinite recursion detected in policy for relation "workspace_members"`. Workspace resolution therefore fails, and the backend answers 403 **even for the user who just logged in**.
    - Signup inserts into `workspace_members` as the wrong role, which gives `new row violates row-level security policy` → 500 "Failed to create user profile."
- **Reproduction (UI, as shipped):**
  1. Restart the backend.
  2. Sign up and verify a user.
  3. Log in through the web UI.
- **Expected:** the onboarding screen.
- **Actual:** "Couldn't reach DryRun. Check your connection and try again." `GET /api/v1/onboarding/status` returns 403 `FORBIDDEN "You do not have access to this workspace."` Any other logged-in user also gets 403 from then on. Any new signup returns 500 until the process restarts.
- **Evidence:**
  - ![First UI login](audit-evidence/BUG-002-first-login-cannot-reach-dryrun.png)
  - ![Signup after any login](audit-evidence/BUG-002-signup-fails-after-any-login.png)
  - Also `audit-evidence/BUG-002-alice-after-bob-logs-in.png` and `BUG-002-bob-after-login.png` (both show the same 403 screen).
  - API repro: [`audit-evidence/logs/BUG-002-shared-client-identity-repro.txt`](audit-evidence/logs/BUG-002-shared-client-identity-repro.txt).
  - Traces:
    - `audit-evidence/traces/BUG-002-first-ui-login-403.trace.zip`
    - `audit-evidence/traces/BUG-002-two-users-identity-swap.trace.zip`
    - `audit-evidence/traces/BUG-002-signup-after-login-500.trace.zip`
- **Console/network:**
  - `HTTP 403 GET /api/v1/onboarding/status`
  - `alice /onboarding/status before bob login=403, after=403`
  - `signup after a login -> 500 {"error":"INTERNAL_ERROR","message":"Failed to create user profile."}`
- **Root cause:** using the privileged singleton for user-session auth flows, compounded by a self-referencing RLS policy.
- **Remediation:**
  - Run user-facing auth calls (`signInWithPassword`, `refreshSession`, `verifyOtp`, `updateUser`) on a **fresh, per-request anon client**, or call the GoTrue REST endpoints directly. Never call session methods on the admin client.
  - Add a regression test that logs in user A and then performs an admin-only query.
  - Rewrite `workspace_members_self_workspace` to use a `SECURITY DEFINER` helper such as `is_workspace_member(ws uuid)`, so it does not query its own table under RLS.
  - Separately, review the `users` table, which has **no RLS enabled**. This is harmless while all access goes through the service role, but it is risky defence-in-depth.
- **Reproducible:** yes, every time (3/3 as-shipped tests failed in both full runs).
- **Security note:** no cross-tenant data was disclosed in testing. The failure mode was denial (403/500), not leakage. However, server-side code running with a user's privileges in place of the service role is a serious architectural hazard, and its effects depend on which user logged in last.

### BUG-003: Debriefs and scores are never generated
- **Severity:** CRITICAL
- **Affected:** post-session debrief, skill scoring, skill trend/curriculum recompute, rolling conversation summaries, demo debrief, and (by code inspection) subscription renewal dispatch and dunning.
- **Description:**
  - `jobs/queues.ts:74` passes the caller's `idempotencyKey` as BullMQ's `jobId`.
  - BullMQ 5.81.5 rejects custom IDs containing `:` (`bullmq/dist/cjs/classes/job.js:1075`, "Custom Id cannot contain :").
  - Every caller uses a colon key:
    - `debrief:${sessionId}`, `score:${sessionId}` (`session.service.ts:582-583`, `demo.service.ts:244-247`)
    - `summarize:${id}:${seq}` (`session.service.ts:514`)
    - `trend:`, `curriculum:` (`scoreSessionSkills.worker.ts:24-25`)
    - `renewal-dispatch:${sub.id}:${period_end}` (`scheduler.ts:210`)
    - `renewal-dunning:...` (`attemptRenewalCharge.worker.ts:214`)
  - `enqueueSessionCompletionJobs` catches the error and logs "the debrief sweeper will retry", but the sweeper re-enqueues with the same keys and fails the same way.
- **Reproduction:**
  1. Complete a session (two messages, then End).
  2. Wait.
  3. Query `session_debriefs` and `session_skill_scores` for that session.
- **Expected:** a debrief and scores within about 10–20 seconds.
- **Actual:** the session status is `completed`, with **0 debrief rows** and **0 skill-score rows**. The backend log contains 38 `Custom Id cannot contain :` errors during the run. The UI stays on "Coaching your results… This usually takes 10–20 seconds" indefinitely, and Progress still says "Complete your first session to earn your first badge".
- **Evidence:**
  - ![Debrief never generated](audit-evidence/BUG-003-debrief-never-generated.png)
  - ![Progress after a completed session](audit-evidence/BUG-003-progress-after-session.png)
  - Trace: `audit-evidence/traces/BUG-003-debrief-never-generated.trace.zip`.
- **Console/network:** the API returns 200 for session end; the error appears only in the server log (`Failed to enqueue post-session jobs` with `Custom Id cannot contain :`).
- **Root cause:** an idempotency-key format that is incompatible with the BullMQ version in use; unit tests mock BullMQ.
- **Remediation:**
  - Use `-` or `_` as the separator, or hash the key, in `enqueue()` itself so every caller is fixed at once.
  - Add one integration test that enqueues against a real Redis.
  - Alert on enqueue failures.
- **Reproducible:** yes, every time for the debrief/score path. Renewal/dunning were not executed (no Flutterwave credentials), so that part is inferred from code.
- **Impact:** the product's core value, the coached debrief, never appears. The billing impact is that renewals would silently never be charged.

### BUG-004: Documented start scripts point at missing files
- **Severity:** HIGH
- **Affected:** deployment/start-up.
- **Description:** `tsconfig.json` uses `rootDir: "."`, so `tsc` emits to `dist/src/...`, but the scripts reference other paths:

  | Script | Points at |
  |---|---|
  | `start` | `dist/server.js` |
  | `start:all` | `dist/start-all.js` |
  | `start:worker` | `dist/jobs/index.js` |
  | `dev` | `server.ts` (the real file is `src/server.ts`) |

- **Reproduction:**
  1. `npm run build`.
  2. Run `npm start`, `npm run start:all`, `npm run start:worker` or `npm run dev`.
- **Expected:** the server starts.
- **Actual:** `Error: Cannot find module '/.../backend/dist/server.js'` (or the equivalent path for each script), with exit code 1.
- **Evidence:** [`audit-evidence/logs/BUG-004-start-scripts-broken.txt`](audit-evidence/logs/BUG-004-start-scripts-broken.txt).
- **Root cause:** the scripts were not updated when sources moved under `src/`.
- **Remediation:** point the scripts at `dist/src/...` and `src/...`, or set `rootDir: "src"` and move the scripts and tests out of the compile root. Add a CI step that runs the start script and probes `/health`.
- **Reproducible:** yes. It is HIGH rather than CRITICAL only because the workaround is obvious to an engineer, but a deploy that follows the scripts fails.

### BUG-005: Duplicate signup returns 500
- **Severity:** MEDIUM
- **Affected:** signup.
- **Description:** `auth.service.ts:193` detects duplicates with `error.message.includes('already registered')`. Supabase Auth v2.177 returns "A user with this email address has already been registered" with `code: "email_exists"`, so the check misses and the generic 500 is thrown.
- **Reproduction:** sign up the same email twice.
- **Expected:** a handled response: either a generic success (no enumeration) or a 409 that the UI handles.
- **Actual:** second call → `500 {"error":"INTERNAL_ERROR","message":"Signup failed. Please try again."}`.
- **Evidence:** `audit-evidence/traces/BUG-005-duplicate-signup-500.trace.zip`; Playwright annotation in `e2e/reports/isolated/results.json`.
- **Root cause:** matching on error-message text.
- **Remediation:** check `error.code === 'email_exists'` (and `status === 422`), and decide deliberately between the no-enumeration and 409 behaviours.
- **Reproducible:** yes.

### BUG-006: History search returns 500 for multi-word or special-character queries
- **Severity:** MEDIUM
- **Affected:** History search.
- **Description:** `session.routes.ts:74` passes raw user input to `query.textSearch('search_vector', search)`. With no `type`, that becomes a `to_tsquery` call, and `to_tsquery` raises a syntax error on spaces and operators.
- **Reproduction:** `GET /api/v1/sessions?search=price%20objection`.
- **Expected:** 200 with matching (or no) results.
- **Actual:** `500 INTERNAL_ERROR`. `search=%25_%5C` also returns 500. Single words, `can't`, `50%` and `c++` return 200.
- **Evidence:** [`audit-evidence/logs/BUG-006-session-search-500.txt`](audit-evidence/logs/BUG-006-session-search-500.txt), `audit-evidence/traces/BUG-006-search-500.trace.zip`.
- **Root cause:** unsanitised tsquery input.
- **Remediation:** `textSearch('search_vector', search, { type: 'websearch' })` (or `'plain'`), and map database errors to 400.
- **Reproducible:** yes.

### BUG-007: Debrief pending screen has no timeout or error state (WITHDRAWN, see §16)
> **Correction:** the screen does time out after 90 s. The description below is wrong and is kept only for the record.

- **Severity:** MEDIUM
- **Affected:** the post-session screen.
- **Description:** the screen promises "10–20 seconds" and polls forever. There is no failure state, no "we're still working, we'll notify you" message, and no support path. It is exposed today by BUG-003, but any worker outage would produce the same experience.
- **Reproduction:** end a session while debrief generation is failing.
- **Expected:** after a bounded wait, an honest status with a retry or notify option.
- **Actual:** the spinner never stops. The test waits 60 s, and manual runs left it for several minutes with no change.
- **Evidence:** ![Debrief pending forever](audit-evidence/BUG-003-debrief-never-generated.png)
- **Remediation:**
  - Time out the UI after about 60 s with a clear message.
  - Expose a `debrief_status` (pending / failed) from the backend.
  - Add a "retry generation" endpoint.
- **Reproducible:** yes, whenever no debrief is generated.

### BUG-008: Whitespace-only input accepted
- **Severity:** MEDIUM
- **Affected:** live-session messages; instant-setup (goal / persona) fields.
- **Description:** the Zod schemas use `z.string().min(1)` without `.trim()`.
- **Reproduction:**
  1. `POST /sessions/:id/messages` with `{"content":"   "}` → 200, and an AI turn is consumed.
  2. Instant-setup with whitespace-only fields → 200, and a persona and goal are created with blank values.
- **Expected:** 400.
- **Actual:** 200.
- **Evidence:** `audit-evidence/traces/BUG-008-whitespace-message.trace.zip`, `audit-evidence/traces/BUG-008-whitespace-instant-setup.trace.zip`.
- **Remediation:** use `z.string().trim().min(1)` on all free-text fields.
- **Reproducible:** yes. The web UI disables Send for empty input, but the API does not enforce it, so direct callers and mobile edge cases are not covered.

### BUG-010: Misleading "Couldn't reach DryRun" copy for 403
- **Severity:** LOW
- **Affected:** the global error state.
- **Description:** authorization failures are presented as a connectivity problem, which sends users and support in the wrong direction. The Retry button sits slightly off-centre on this screen.
- **Evidence:** ![403 shown as connectivity error](audit-evidence/BUG-002-first-login-cannot-reach-dryrun.png)
- **Remediation:** distinguish network, 401, 403 and 5xx; offer "Sign out" for 401/403.

### BUG-011: Email-link route mismatch (potential risk)
- **Severity:** LOW (potential risk; the impact depends on deployment configuration)
- **Description:**
  - `emailHook.service.ts:119` builds `${FRONTEND_URL}/verify-email?token=...`. The Expo route is `app/verify-email/[token]`, so in the web app this URL renders "Unmatched Route".
  - The backend also serves its own `/verify-email` HTML pages (`webLinks.routes.ts`). The link works only if `FRONTEND_URL` points at the **backend** origin.
  - `FRONTEND_URL` is also the CORS allow-origin, and it defaults to `http://localhost:5173`. A single variable therefore has two conflicting meanings.
- **Evidence:** code references above. Real email delivery was not tested.
- **Remediation:** introduce a separate `EMAIL_LINK_BASE_URL`, or make the web route accept `?token=`.

### BUG-012 to BUG-015: UI/UX
See §10.

## 7. Security findings

**Confirmed defects:** BUG-002 (privilege confusion in the server's database client; see §6). No other exploitable security defect was found.

**Controls verified (tests passing):**

| Area | Result |
|---|---|
| Unauthenticated access | 14 protected endpoints return 401 |
| Forged JWT, `alg:none`, payload swapped with the original signature | Rejected (401) |
| IDOR: user B against user A's session | 13 endpoints (get, messages, replay, export, debrief, comparison, send, rename, set goal, archive, retry, end, delete) return 4xx; nothing disclosed or changed |
| Cross-workspace `x-workspace-id` header | 403 on 6 workspace-scoped endpoints |
| Persona IDOR | Read, patch, delete and "start a session with A's persona" all return 4xx |
| Admin endpoints as a normal user | 403 |
| Malformed IDs, SQL-ish and path-traversal IDs | 404, never 500 |
| Email-hook signature (Standard Webhooks) | Unsigned or bad signature rejected |
| Flutterwave webhook `verif-hash` | Missing or wrong hash rejected |
| Login brute force | 429 after 8 attempts |
| Demo `/start` | 429 after 5 |
| Account enumeration | Login (wrong password vs unknown email) and forgot-password give identical responses |
| Reflected XSS on server-rendered token pages | Not reflected |
| Stored HTML/script in messages | Stored verbatim and rendered as text (React Native Web escapes it) |
| Security headers | Helmet CSP, HSTS, `X-Frame-Options`, `nosniff`, `Referrer-Policy`; no `X-Powered-By` |
| Error bodies | Generic; no stack traces leaked, even on the 500s |
| Disallowed CORS origin | Not reflected in `Access-Control-Allow-Origin`, but answered with 500 (BUG-009) |

**Potential risks and recommendations (not defects):**
- The web build keeps the **refresh token in `localStorage`**, so any XSS would allow session theft. The CSP is strict and no XSS was found; consider httpOnly cookies for the web build.
- The `users` table has **no RLS** (see BUG-002).
- The persona snapshot sent to the LLM includes internal fields, and custom goal text is not delimited or escaped in the prompt. The risk of prompt injection is low, since schema-validated output limits the impact. Recommendation: wrap user text in delimiters and strip internal fields.
- The console email provider logs verification tokens. It is dev-only, but make sure it can never be enabled when `NODE_ENV=production`.

## 8. Data-integrity findings

**Verified correct (Postgres checked after each scenario):**

| Scenario | Result |
|---|---|
| 5 simultaneous messages to one session | 1 accepted (200), 4 rejected (409); exactly 1 user and 1 buyer row; no duplicate `sequence_index` |
| Same `Idempotency-Key` / `client_message_id` sent twice | 1 persisted message |
| 5 concurrent session ends | One state transition; no 5xx; no duplicate debrief rows |
| Free-plan quota race (enforcement on, limit 4, 8 parallel creates) | Exactly 4 created; the rest returned 402 |
| Delete while a message is in flight | No orphaned rows; no 5xx |
| Send after end | Rejected |
| Hard refresh mid-session | All 4 messages restored in order |
| Unicode / RTL / emoji / HTML in names and messages | Stored and returned byte-for-byte |
| AI outage | No phantom user row persisted; the typed message stays in the UI for retry |

**Defects:**
- **BUG-003:** completed sessions permanently lack a debrief and scores. This is a gap in data completeness, and sessions completed while the bug is live will need a backfill once it is fixed.
- **BUG-008:** blank personas, goals and messages can be persisted.
- **BUG-002:** signup can fail part-way. The Auth user is created but the profile/workspace insert fails, so retries hit the duplicate path (BUG-005). The code has a rollback path (`auth.service.ts:209` comment); its completeness under this failure was not separately verified.

## 9. Performance and reliability

**Reliability (as shipped):** the process exits after the first logged request (BUG-001), and the first login poisons the shared client for every user (BUG-002). In their current state, neither the API's availability nor its correctness can be measured meaningfully.

**Resilience (with workarounds), all 7 tests pass:**

| Fault | Behaviour observed |
|---|---|
| Malformed AI JSON on one call | Recovered; no raw JSON shown ![malformed](audit-evidence/RES-ai-malformed-once.png) |
| AI outage (all models 500) | "Failed to send — tap to retry"; works after recovery ![outage](audit-evidence/RES-ai-outage.png) |
| Slow AI (beyond the 15 s gateway timeout) | Send disabled while pending; a recoverable error after about 15 s ![slow](audit-evidence/RES-ai-slow-in-progress.png) |
| Browser offline | Error shown, no phantom success, retry works ![offline](audit-evidence/RES-offline-send.png) |
| Dashboard API 500 | Error state with retry, no blank screen ![dash](audit-evidence/RES-dashboard-500.png) |
| Backend killed and restarted mid-session | "Failed to send — tap to retry", then recovers ![down](audit-evidence/RES-backend-down.png) |
| Revoked or invalid token | Returned to welcome/login |

A minor UX point: while a failed message is pending, the composer is locked until the user taps retry. This is defensible, but it could confuse users.

**Observations:**
- `/health/ready` briefly reports `redis: false` right after boot.
- The background workers run in the same process as the API in `start-all` mode, so BUG-001 also kills the job workers.

**Not measured:** load and throughput, p95 latency under concurrency, and real AI latency or cost. The stand-in AI responds instantly, so timings would be meaningless. The local stack had been shut down by the time a latency sample could be taken. Per-file wall-clock durations are in `results.json`; for example, a full core journey with UI takes about 77 s, most of it deliberate waits.

## 10. UI and responsive findings

All 8 responsive tests pass the overflow metric (`scrollWidth == viewport width`) at 320×568, 412×915, 820×1180 and 1440×900, on welcome, signup, login, home, new session, live session, settings and history. Screenshots: `audit-evidence/RESP-<viewport>-<screen>.png`.

| 320 px home | 412 px live session | Desktop new session |
|---|---|---|
| ![](audit-evidence/RESP-iphone-se-home.png) | ![](audit-evidence/RESP-pixel-7-live.png) | ![](audit-evidence/RESP-desktop-session-new.png) |

**BUG-012 (LOW): header "Account" button clipped at 320 px.**
- On the home screen the right-hand header actions (Inbox, Buyers, Account) do not fit, and "Account" is cut off. There is no page-level overflow; the clipping happens inside the header row.
- It is fine at 412 px and above.
- Fix: collapse the actions into a menu, or use icon-only buttons below about 360 px.

![Header clipped at 320px](audit-evidence/BUG-012-home-header-clipped-320px.png)

**BUG-013 (LOW): inputs have no accessible names.**
- The signup and login inputs have no `<label>`, `aria-label`, `aria-labelledby` or `id`, so `getByLabel('Email')` finds nothing.
- Screen readers announce them only by placeholder, and the label disappears once the user starts typing.
- Fix: set `accessibilityLabel` on each `TextInput` (react-native-web maps it to `aria-label`).

**BUG-014 (LOW): stale live-session hint.** "Updates after your first message" stays visible after messages are exchanged. In one exploratory run, the natural-ending banner was also lost after a reload; this was not reproduced in the final run and is not counted.

**BUG-015 (LOW): "Team progress — avg 0 members" on a solo account.** Hide the team widgets for workspaces with only one member.

**Positive results:**
- Client-side validation is clear: ![signup empty](audit-evidence/VAL-signup-empty.png) ![wrong password](audit-evidence/VAL-login-wrong-password.png)
- A rapid triple-click on signup sends exactly 1 request.
- Onboarding blocks empty fields: ![onboarding](audit-evidence/VAL-onboarding-empty.png)
- Core screens with workarounds: ![home](audit-evidence/OK-home-after-onboarding.png) ![live](audit-evidence/OK-live-session.png) ![history](audit-evidence/OK-history.png)

## 11. Failed and partially tested workflows

| Workflow | Status | Why |
|---|---|---|
| Real UI login → onboarding | ❌ Failed | BUG-002 (tested as shipped) |
| Debrief, scores, progress, badges | ❌ Failed | BUG-003 |
| Playbooks, skill trend, retry-vs-original comparison | ⚠️ Blocked | Depend on debrief and scores (BUG-003); screens render empty states only |
| Signup | ⚠️ Partial | Works on a fresh process; fails after any login (BUG-002); duplicate returns 500 (BUG-005) |
| Email verification from a real email link | ⚠️ Partial | Verified through the API using the token from the console provider; the link format mismatches the web route (BUG-011) |
| History search | ⚠️ Partial | Single words work; phrases return 500 (BUG-006) |
| Uploads | ⚠️ Partial | Only authorization (401) tested; Storage not running |
| Demo flow | ⚠️ Partial | Entry and rate limit tested; the demo debrief is affected by BUG-003 (same key pattern, by code) |
| Renewal / dunning | ⚠️ Not executed | Inferred broken from code (BUG-003); no payment credentials |

## 12. Limitations and untested areas

**Not tested:**
- Google OAuth
- Flutterwave checkout, payment, webhook happy path and renewals (no credentials; only signature rejection tested)
- Supabase Storage uploads (the native module build was blocked in the sandbox)
- Realtime subscriptions (polling fallback only)
- Real email delivery
- Push notifications
- Native iOS/Android builds (only the web build was tested)
- Real LLM behaviour, quality, latency and cost
- Workspace invites and team flows
- Admin user flows beyond the 403 check
- Cron and scheduled jobs (other than reading the scheduler code)
- Load and performance testing
- Data export contents
- Account deletion end to end (authorization only)

**Method caveats:**
- The isolation-mode workaround means the passing UI journeys show what works *after* BUG-001/002 are fixed, not what works today.
- An Expo dev server, not a production web export, served the frontend.
- All findings are against a local stack that mirrors Supabase. Hosted Supabase may differ in details such as Auth error messages, although the BUG-002 and BUG-003 mechanisms are client- and library-level and do not depend on the host.

## 13. Severity summary

| Severity | Count | IDs |
|---|---:|---|
| CRITICAL | 3 | BUG-001, BUG-002, BUG-003 |
| HIGH | 1 | BUG-004 |
| MEDIUM | 4 (3 after BUG-007 was withdrawn) | BUG-005, BUG-006, BUG-007 (withdrawn), BUG-008 |
| LOW | 7 | BUG-009, BUG-010, BUG-011, BUG-012, BUG-013, BUG-014, BUG-015 |
| **Total** | **15** | |

## 14. Overall assessment

### Verdict: **NOT READY**

The underlying engineering is better than the verdict suggests. Tenancy, authorization, idempotency, race handling and degraded-mode UX were all correct under deliberately hostile tests. However, three independent critical defects each stop a real user from logging in, keeping the server up, or receiving a debrief. None of them shows up in the existing 515 green unit tests, because those tests mock exactly the boundaries that fail.

**Can this be demoed to a founder?**
Not as shipped. The server crashes on the first request and the first login lands on an error screen. A *controlled* demo is possible only on a hand-prepared instance with pino-http pinned and the backend restarted after login, and even then the debrief, which is the payoff, will never appear. Fix BUG-001 to BUG-003 first. After that, a demo is realistic within days.

**Can a small group of real users be allowed in?**
No. With more than one user, BUG-002 locks everyone out after the second login, and signups fail. Users who completed sessions would never get debriefs.

**What must be fixed before onboarding users?**
- BUG-001, BUG-002 (both the client and the RLS policy) and BUG-003.
- BUG-004, so deployments start.
- BUG-005, since duplicate signup is a common real-world path.
- BUG-007, so that any future worker failure is visible to users.
- A backfill/sweeper run for sessions completed without debriefs.

**What can wait?**
- BUG-006 and BUG-008 (fix soon; both are small).
- BUG-009 to BUG-015.
- Moving refresh tokens out of `localStorage`.
- Enabling RLS on `users`.
- Load testing (do it before a wide launch, not a pilot).

**Five highest-priority next actions:**
1. Pin `pino-http@^10` (or upgrade pino to 10) and add a CI boot-and-request smoke test (BUG-001).
2. Move all user-session auth calls off the shared service-role client onto per-request anon clients, fix the recursive `workspace_members` policy, and add a regression test for two users logging in one after the other (BUG-002).
3. Make `enqueue()` sanitise job IDs (no `:`), add one real-Redis BullMQ integration test, and backfill missing debriefs (BUG-003).
4. Fix the start scripts and prove them in CI (BUG-004).
5. Handle duplicate signup by error code, and give the debrief screen a timeout and failure state (BUG-005, BUG-007).

## 15. Remediation priorities

| Priority | Item | Findings | Effort (estimate) |
|---|---|---|---|
| P0, blocks any use | Fix the logger version mismatch | BUG-001 | < 1 h |
| P0 | Isolate auth sessions from the admin client; fix the recursive RLS policy | BUG-002 | 0.5–1 day |
| P0 | Job-ID format, integration test, debrief backfill | BUG-003 | 0.5 day |
| P0 | Correct start scripts plus CI start check | BUG-004 | < 1 h |
| P1, before a pilot | Duplicate-signup handling; debrief timeout/failure state; trim-validate free text; `websearch` tsquery | BUG-005, 007, 008, 006 | 1 day |
| P1 | Integration tests against real Supabase Auth, BullMQ and pino-http in CI, plus running this Playwright suite in CI | All CRITICALs | 1–2 days |
| P2, before a wider launch | Return 4xx for CORS/JSON/size errors; distinguish 403 vs network copy; separate the email-link base URL | BUG-009, 010, 011 | 0.5 day |
| P2 | 320 px header, input accessibility labels, live hint, solo "team" widgets | BUG-012 to 015 | 0.5 day |
| P3, hardening | httpOnly refresh cookie for web; RLS on `users`; prompt-input delimiting; load test; test uploads/OAuth/payments end to end with real services | Recommendations | — |

## 16. Remediation and re-test (added after the fixes)

The findings above describe commit `76b7913`. They were fixed on branch `fix/production-readiness-findings`, one commit per fix, and the full suite was re-run on that branch with **no** `--no-save` workaround (dependencies from `npm ci`).

| Phase | Before | After |
|---|---|---|
| Playwright, isolated (57 tests) | 49 pass / 8 fail | **57 pass / 0 fail** |
| Playwright, as-shipped real-UI login (3 tests) | 0 pass / 3 fail | **3 pass / 0 fail** |
| Backend vitest (DB + Redis) | 416 pass / 12 skipped | **444 pass / 0 skipped** (includes new regression tests) |
| Frontend jest | 99 pass | **102 pass** |
| Typecheck (backend, frontend) | clean | clean |
| Lint | 0 errors | 0 errors (warnings unchanged in kind) |

Raw results: `e2e/reports/post-fix/`. Post-fix screenshots: `audit-evidence/post-fix/` (for example `OK-debrief.png`, which shows a generated debrief with skill scores). The pre-fix evidence above is kept unchanged.

| ID | Status | How it was fixed | Verified by |
|---|---|---|---|
| BUG-001 | Fixed | `pino-http` pinned to `^10.5.0` | Real-middleware regression test (fails on 11.0.0); whole e2e run on the lockfile install |
| BUG-002 | Fixed | `supabaseAuthClient()` for session-creating auth calls; migration `0034` replaces the recursive policy with a `SECURITY DEFINER` function | Regression tests; the 3 as-shipped UI tests; RLS check in Postgres |
| BUG-003 | Fixed | `enqueue()` maps keys through `toJobId()` (escapes `:`) | Test against real BullMQ and Redis (fails without the fix); e2e debrief, scores and progress now pass |
| BUG-004 | Fixed | Scripts point at `dist/src/...` and `src/...`; CI step checks they exist | `npm start`, `start:all` and `dev` booted and stayed up |
| BUG-005 | Fixed | Match `email_exists`; 400 for Auth-side email validation | Unit tests; e2e duplicate-signup and long-email tests |
| BUG-006 | Fixed | `textSearch(..., { type: 'websearch' })` | e2e pagination/search test |
| BUG-007 | **Withdrawn, finding was wrong** | None needed | The debrief screen already has a 90 s timeout with a "Still working on it" message and a "Check again" button (`useDebrief.ts`). My test only waited 60 s and I did not verify the screen beyond that, so I reported it incorrectly. It is not counted. |
| BUG-008 | Fixed | Whitespace-only free text rejected; names and titles trimmed | Unit tests; e2e tests |
| BUG-009 | Fixed | 403 for a blocked origin, 400 `INVALID_JSON`, 413 `PAYLOAD_TOO_LARGE` | Middleware tests; e2e tests |
| BUG-010 | Fixed | Gate error carries a reason (offline / forbidden / server) with matching copy; buttons centred | Unit test (403 maps to forbidden) |
| BUG-011 | Fixed | New `EMAIL_LINK_BASE_URL` (falls back to `FRONTEND_URL`); `?token=` routes added in the web app | Unit test for the link base. **The new web routes were typechecked but not opened in a browser, and real email delivery is still untested.** |
| BUG-012 | Fixed | Header actions wrap | 320 px screenshot (`post-fix/RESP-iphone-se-home.png`) |
| BUG-013 | Fixed | `accessibilityLabel` from the label prop | Component test |
| BUG-014 | Fixed | Persisted live state counts as a real reading once the buyer has replied | Reducer unit test. Not re-checked in a browser. |
| BUG-015 | Fixed | Team card hidden unless the workspace has more than one member | **Not re-verified visually**: the post-fix runs use fresh accounts that show the first-run home screen instead. |

**Still not tested after the fixes:** the same areas listed in §12 (uploads, OAuth, payments and renewals, real email, realtime, native apps, real AI, load). Renewal and dunning jobs use the same key pattern as the debrief jobs, so they are covered by the same fix, but they were not executed. Sessions already completed without a debrief before the fix are not backfilled by this change.

**Recommended before relying on this:** apply migration `0034` to every environment, set `EMAIL_LINK_BASE_URL` to the API's public origin, and run the sweeper or a one-off job for sessions completed while debriefs were broken.

**Updated verdict:** the three blocking defects are fixed and re-tested, and 60 of 60 tests pass. I would now describe the app as **READY FOR CONTROLLED DEMONSTRATIONS**, not yet ready for a real-user pilot until the untested areas above (email delivery, payments, uploads and real AI behaviour) have been exercised against real services. This is my judgement from what was tested locally, not a guarantee.

---

*The findings in §1-§15 were produced by executing the code at the commit above, with no application code changed; §16 describes the later fixes. The only environment change was the sandbox-only `pino-http` install disclosed in §2. No secrets appear in this report or the evidence; tokens in traces are redacted.*
