#!/usr/bin/env bash
# start.sh — run KickPage in the background (stop it with ./stop.sh)
#
# Usage:
#   ./start.sh                  # all network interfaces (IPv4 and IPv6), port 8080
#   ./start.sh --port N         # override port
#   HOST=127.0.0.1 ./start.sh   # this machine only
#   ./start.sh --help
#
# Without a password (npm run hash-password, then put it in .env), anyone who can reach the
# port can change everything.
#
# Settings come from the environment and from a ".env" file next to this script (see
# .env.example); the environment wins. See the README for the list of variables.

set -euo pipefail

usage() { sed '/^#/!q' "$0" | sed '1d; s/^# \{0,1\}//'; }

PORT="${PORT:-8080}"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --port) [[ $# -ge 2 ]] || { echo "--port needs a number" >&2; exit 2; }; PORT="$2"; shift 2 ;;
    --help | -h) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done
export PORT
export HOST="${HOST:-::}" # "::" accepts IPv4 and IPv6 on every interface

# A relative CONFIG_DIR means relative to where you ran the script from.
if [[ -n "${CONFIG_DIR:-}" && "$CONFIG_DIR" != /* ]]; then
  export CONFIG_DIR="$PWD/$CONFIG_DIR"
fi

DIR="$(cd "$(dirname "$0")" && pwd)"
RUN_DIR="$DIR/.run"
PID_FILE="$RUN_DIR/kickpage.pid"
LOG_FILE="$RUN_DIR/kickpage.log"
SERVER="$DIR/server/index.ts"
cd "$DIR"

# True only if the recorded PID is alive and is this KickPage (PIDs get reused).
running_pid() {
  [[ -f "$PID_FILE" ]] || return 1
  local pid
  pid="$(cat "$PID_FILE")"
  [[ "$pid" =~ ^[0-9]+$ ]] || return 1
  [[ "$(ps -ww -p "$pid" -o command= 2>/dev/null)" == *"$SERVER"* ]] || return 1
  echo "$pid"
}

if pid="$(running_pid)"; then
  echo "KickPage is already running (PID $pid). Run ./stop.sh first to restart it."
  exit 0
fi

command -v node >/dev/null || { echo "Node.js is not installed (22.18 or newer is required)." >&2; exit 1; }
node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 18) ? 0 : 1)' ||
  { echo "Node $(node --version) is too old; 22.18 or newer is required." >&2; exit 1; }

# Install and build only when needed.
[[ -d node_modules ]] || npm ci
if [[ ! -f dist/web/index.html ]] ||
  [[ -n "$(find web server/schema.ts vite.config.ts package.json -type f -newer dist/web/index.html)" ]]; then
  npm run build
fi

mkdir -p "$RUN_DIR"
[[ -f "$LOG_FILE" ]] && mv -f "$LOG_FILE" "$LOG_FILE.1" # keep the previous run's log

KICKPAGE_BACKGROUND=1 node --env-file-if-exists="$DIR/.env" "$SERVER" >"$LOG_FILE" 2>&1 </dev/null &
pid=$!
echo "$pid" >"$PID_FILE"

# Wait until it is listening, so failures (port in use, bad config) are reported here.
for _ in $(seq 1 100); do
  if grep -q '^KickPage listening' "$LOG_FILE"; then
    if [[ "$HOST" == "::" || "$HOST" == "0.0.0.0" ]]; then
      echo "KickPage is running on all network interfaces (PID $pid):"
      node -e '
        const port = process.env.PORT;
        const nets = Object.values(require("node:os").networkInterfaces()).flat();
        const lan = nets.filter((n) => n.family === "IPv4" && !n.internal).map((n) => n.address);
        for (const host of ["localhost", ...lan]) console.log(`  http://${host}:${port}`);
      '
      if grep -q '^Login: required' "$LOG_FILE"; then
        echo "Login: required."
      else
        echo "No login: anyone who can reach this port can read and change everything."
        echo "Set a password with: npm run hash-password"
      fi
    else
      echo "$(grep '^KickPage listening' "$LOG_FILE") (PID $pid)"
    fi
    echo "Log: $LOG_FILE"
    echo "Stop with: $DIR/stop.sh"
    exit 0
  fi
  kill -0 "$pid" 2>/dev/null || break
  sleep 0.1
done

echo "KickPage did not start. Last lines of $LOG_FILE:" >&2
tail -n 20 "$LOG_FILE" >&2
kill "$pid" 2>/dev/null || true
rm -f "$PID_FILE"
exit 1
