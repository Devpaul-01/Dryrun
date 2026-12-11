#!/usr/bin/env bash
# Creates a verified Dryrun test user through the real API (signup -> console email -> verify-email)
# and prints an access token. Usage: mkuser.sh <email> [password] [displayName]
# Requires: backend on :3001 with EMAIL_PROVIDER=console logging to $BACKEND_LOG.
set -euo pipefail
EMAIL="$1"; PASS="${2:-Str0ngPassw0rd!}"; NAME="${3:-Test User}"
API="${API:-http://localhost:3001/api/v1}"
LOG="${BACKEND_LOG:-/home/claude/infra/backend.log}"
before=$(grep -c 'verify-email?token=' "$LOG" || true)
curl -sf -X POST "$API/auth/signup" -H 'content-type: application/json' \
  -d "{\"email\":\"$EMAIL\",\"password\":\"$PASS\",\"displayName\":\"$NAME\"}" > /dev/null
for _ in $(seq 1 20); do
  now=$(grep -c 'verify-email?token=' "$LOG" || true)
  [ "$now" -gt "$before" ] && break; sleep 0.25
done
TOK=$(grep -o 'verify-email?token=[0-9a-f]*' "$LOG" | tail -1 | cut -d= -f2)
curl -sf -X POST "$API/auth/verify-email" -H 'content-type: application/json' -d "{\"token\":\"$TOK\"}" > /dev/null
curl -sf -X POST "$API/auth/login" -H 'content-type: application/json' \
  -d "{\"email\":\"$EMAIL\",\"password\":\"$PASS\"}" | node -pe 'JSON.parse(require("fs").readFileSync(0)).access_token'
