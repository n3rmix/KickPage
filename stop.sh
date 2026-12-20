#!/usr/bin/env bash
# stop.sh — stop the KickPage instance started by ./start.sh

set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
PID_FILE="$DIR/.run/kickpage.pid"
SERVER="$DIR/server/index.ts"

# Only signal a process that really is this KickPage: a stale PID may belong to something else now.
is_ours() { [[ "$(ps -ww -p "$1" -o command= 2>/dev/null)" == *"$SERVER"* ]]; }

pid="$(cat "$PID_FILE" 2>/dev/null || true)"
if [[ ! "$pid" =~ ^[0-9]+$ ]] || ! is_ours "$pid"; then
  rm -f "$PID_FILE"
  echo "KickPage is not running."
  exit 0
fi

kill "$pid"
for _ in $(seq 1 100); do
  if ! is_ours "$pid"; then
    rm -f "$PID_FILE"
    echo "KickPage stopped."
    exit 0
  fi
  sleep 0.1
done

echo "KickPage did not stop within 10 seconds; forcing it."
kill -9 "$pid" 2>/dev/null || true
rm -f "$PID_FILE"
