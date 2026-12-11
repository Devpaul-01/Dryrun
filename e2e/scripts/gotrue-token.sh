#!/usr/bin/env bash
# Prints a Supabase Auth session (JSON) for an existing, verified user, obtained directly from
# Supabase Auth (password grant) instead of the backend's /auth/login, so the backend's shared
# client is not touched (see BUG-002). Usage: gotrue-token.sh <email> [password]
set -euo pipefail
SUPA="${SUPABASE_URL:-http://127.0.0.1:54321}"
ANON="${SUPABASE_ANON_KEY:?set SUPABASE_ANON_KEY}"
curl -sf -X POST "$SUPA/auth/v1/token?grant_type=password" -H "apikey: $ANON" -H 'content-type: application/json' \
  -d "{\"email\":\"$1\",\"password\":\"${2:-Str0ngPassw0rd!}\"}"
