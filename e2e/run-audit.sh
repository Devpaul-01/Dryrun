#!/usr/bin/env bash
# Runs the audit suite in the required order against an already-running local stack:
#   1) isolation-mode suites (API, UI, responsive)   2) as-shipped suite (leaves backend in BUG-002 state)
# Requires SUPABASE_ANON_KEY for the local stack. Reports: reports/<phase>/{html,results.json,artifacts}
set -u
cd "$(dirname "$0")"
: "${SUPABASE_ANON_KEY:?set SUPABASE_ANON_KEY}"
PW="node node_modules/playwright/cli.js"
curl -s -X POST -d '{"kind":"normal"}' http://127.0.0.1:4010/__mode >/dev/null || true
REPORT_TAG=isolated $PW test --project=isolated-api --project=isolated-ui --project=responsive; a=$?
REPORT_TAG=as-shipped $PW test --project=as-shipped; b=$?
./scripts/restart-backend.sh >/dev/null
echo "isolated exit=$a as-shipped exit=$b"
