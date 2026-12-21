#!/usr/bin/env bash
# Pull-the-plug durability check: start a dry run, kill it with SIGKILL, restart it,
# and print the run.log lines that prove it resumed from the last saved Omega step.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

RUN_SECONDS="${1:-${NIGHTLIGHT_PLUG_SECONDS:-2}}"
RUN_ID="plug-$(date -u +%Y%m%dT%H%M%SZ)-$$"
RUN_LOG="$ROOT_DIR/runs/$RUN_ID/run.log"
OUT_DIR="$ROOT_DIR/.nightlight"
FIRST_OUT="$OUT_DIR/pull-the-plug-first.log"
SECOND_OUT="$OUT_DIR/pull-the-plug-second.log"
mkdir -p "$OUT_DIR"

node src/cli.js --dry-run --sites sites.example.json --run-id "$RUN_ID" >"$FIRST_OUT" 2>&1 &
RUN_PID=$!
sleep "$RUN_SECONDS"

if ! kill -0 "$RUN_PID" 2>/dev/null; then
  wait "$RUN_PID" || true
  echo "nightlight finished before ${RUN_SECONDS}s; pass a shorter N (for example: $0 1)" >&2
  exit 1
fi

kill -9 "$RUN_PID" 2>/dev/null || true
wait "$RUN_PID" 2>/dev/null || true
echo "killed run $RUN_ID with SIGKILL after ${RUN_SECONDS}s"

node src/cli.js --dry-run --sites sites.example.json --run-id "$RUN_ID" >"$SECOND_OUT" 2>&1
echo "restarted run $RUN_ID"

if [[ ! -f "$RUN_LOG" ]]; then
  echo "missing run log: $RUN_LOG" >&2
  exit 1
fi
if ! grep -q 'resumed from step' "$RUN_LOG"; then
  echo "run.log has no resume line; the first process may have finished before the kill" >&2
  tail -n 20 "$RUN_LOG" >&2 || true
  exit 1
fi

echo "run.log lines proving the resume:"
grep -n -E 'resumed from step|resume .* after crash' "$RUN_LOG"
echo "--- entries from the resume onward ---"
awk '/resumed from step|resume .* after crash/{seen=1} seen' "$RUN_LOG" | head -n 25
