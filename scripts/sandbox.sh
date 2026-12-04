#!/usr/bin/env bash
# Isolated test bb for UI checks, so tests never create threads on your real bb.
# It has its own data dir and ports and runs the same bb version as the bb on PATH.
#
#   scripts/sandbox.sh start     start it and install this plugin from the working tree
#   scripts/sandbox.sh install   reinstall the plugin after a change
#   scripts/sandbox.sh stop      stop it (data stays in $BB_SANDBOX_DIR)
#   scripts/sandbox.sh bb ...    run any bb command against the sandbox
#
# Env: BB_SANDBOX_DIR (default ~/.bb-sandbox), BB_SANDBOX_PORT (47786),
#      BB_SANDBOX_DAEMON_PORT (47788), BB_APP_JS (path to bb-app.js; found automatically).
set -euo pipefail

DIR="${BB_SANDBOX_DIR:-$HOME/.bb-sandbox}"
PORT="${BB_SANDBOX_PORT:-47786}"
DAEMON_PORT="${BB_SANDBOX_DAEMON_PORT:-47788}"
URL="http://127.0.0.1:$PORT"
PLUGIN_DIR="$(cd "$(dirname "$0")/.." && pwd)"
LOG="$DIR.log"

find_app() {
  if [ -n "${BB_APP_JS:-}" ]; then echo "$BB_APP_JS"; return; fi
  local version; version="$(bb --version)"
  local app
  for app in "$HOME"/.bb-machines/*/app-versions/"$version"/node_modules/bb-app/dist/bb-app.js; do
    [ -f "$app" ] && { echo "$app"; return; }
  done
  echo "bb-app.js for bb $version not found; set BB_APP_JS" >&2; exit 1
}

up() { curl -fs -o /dev/null --max-time 2 "$URL/"; }
# Drop the calling thread's ids so commands don't point at the real bb's threads.
sbb() {
  env -u BB_THREAD_ID -u BB_PROJECT_ID -u BB_ENVIRONMENT_ID -u BB_THREAD_STORAGE \
    BB_SERVER_URL="$URL" BB_HOST_DAEMON_PORT="$DAEMON_PORT" bb "$@"
}

# Started from a bb thread, the sandbox inherits the real bb's Account Pooler
# (BB_ACCOUNT_POOL_PARENT_*): its agents use the real accounts. Point the
# plugin's own claude call at the same pool. The token is never printed.
install_plugin() {
  sbb plugin install "$PLUGIN_DIR" --yes
  if [ -n "${BB_ACCOUNT_POOL_PARENT_URL:-}" ] && [ -n "${BB_ACCOUNT_POOL_PARENT_TOKEN:-}" ]; then
    sbb plugin config quick-actions set baseUrl "$BB_ACCOUNT_POOL_PARENT_URL" >/dev/null
    sbb plugin config quick-actions set authToken "$BB_ACCOUNT_POOL_PARENT_TOKEN" >/dev/null
    sbb plugin reload quick-actions >/dev/null
    echo "quick-actions uses the parent Account Pooler"
  fi
}

case "${1:-}" in
  start)
    if up; then echo "sandbox already running at $URL"; else
      setsid -f node "$(find_app)" --data-dir "$DIR" --server-port "$PORT" \
        --host-daemon-port "$DAEMON_PORT" --bundled start </dev/null >"$LOG" 2>&1
      for _ in $(seq 1 60); do up && break; sleep 2; done
      up || { echo "sandbox did not start; see $LOG" >&2; exit 1; }
      echo "sandbox running at $URL (log: $LOG)"
    fi
    install_plugin
    ;;
  install) install_plugin ;;
  stop)
    node "$(find_app)" --data-dir "$DIR" stop >/dev/null 2>&1 || true
    for _ in $(seq 1 15); do up || break; sleep 1; done
    up && { echo "sandbox still running at $URL" >&2; exit 1; }
    echo "sandbox stopped"
    ;;
  bb) shift; sbb "$@" ;;
  *) sed -n '2,12p' "$0"; exit 2 ;;
esac
