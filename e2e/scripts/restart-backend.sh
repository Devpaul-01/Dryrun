#!/usr/bin/env bash
# Restarts the locally running Dryrun backend (API + workers, compiled build) so its in-process
# state (notably the shared Supabase client's in-memory session, see BUG-002) starts clean.
set -euo pipefail
BACKEND_DIR="${BACKEND_DIR:-/home/claude/Dryrun/backend}"
LOG="${BACKEND_LOG:-/home/claude/infra/backend.log}"
pkill -f "dist/src/start-all.js" || true
for _ in $(seq 1 20); do pgrep -f "dist/src/start-all.js" >/dev/null || break; sleep 0.25; done
# The suite creates many accounts from one IP; reset the (Redis-backed) rate-limit counters in the
# local test Redis so signup limits do not block provisioning. The login brute-force test re-fills them.
redis-cli --scan --pattern 'ratelimit:*' | xargs -r redis-cli del >/dev/null
cd "$BACKEND_DIR"
nohup node dist/src/start-all.js >> "$LOG" 2>&1 &
for _ in $(seq 1 120); do
  if curl -sf -m 1 http://localhost:3001/health/ready >/dev/null; then echo "backend ready"; exit 0; fi
  sleep 0.25
done
echo "backend did not become ready" >&2; exit 1
