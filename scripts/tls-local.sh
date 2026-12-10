#!/usr/bin/env bash
# Provision and run a project-local Caddy TLS edge.
#
# Why a JSON config: Caddy's internal issuer accepts `lifetime` (so the leaf
# lives 8760h instead of the 12h default) but the Caddyfile syntax does not
# expose that field. The JSON is validated by `caddy validate` before any run.
#
# Usage:
#   scripts/tls-local.sh provision   # issue + export certs, then stop
#   scripts/tls-local.sh up          # start the local edge on 127.0.0.1:8444
#   scripts/tls-local.sh down        # stop it
#   scripts/tls-local.sh status      # exit 0 when listening
#   scripts/tls-local.sh verify      # run tests/tls-local-verify.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TLS="$ROOT/tls"
DATA="$TLS/caddy-data"
CONF="$TLS/caddy.json"
PID="$TLS/caddy.pid"
LOG="$TLS/caddy.log"
PORT=8444
HOST=localhost
CA="$DATA/pki/authorities/local/root.crt"
INT="$DATA/pki/authorities/local/intermediate.crt"
LEAF_DIR="$DATA/certificates/local/$HOST"

is_up() {
# STEP 0 — liveness probe: a real TCP connect, not a pid guess
  (exec 3<>"/dev/tcp/127.0.0.1/$PORT") >/dev/null 2>&1
}

up() {
# STEP 3 — start the edge and wait for the TLS listener
  if is_up; then
    echo "already listening on 127.0.0.1:$PORT"
    return 0
  fi
  mkdir -p "$TLS" "$DATA"
  nohup caddy run --config "$CONF" >"$LOG" 2>&1 &
  echo $! >"$PID"
  for _ in $(seq 1 40); do
    if is_up; then
      echo "listening on 127.0.0.1:$PORT (pid $(cat "$PID"))"
      return 0
    fi
    sleep 0.25
  done
  echo "caddy did not start; last log lines:" >&2
  tail -n 20 "$LOG" >&2 || true
  return 1
}

down() {
  if [ -f "$PID" ]; then
    kill "$(cat "$PID")" 2>/dev/null || true
    rm -f "$PID"
  fi
  for _ in $(seq 1 20); do
    is_up || return 0
    sleep 0.1
  done
  return 0
}

status() {
  is_up
}

provision() {
# STEP 1 — require the Caddy binary
  command -v caddy >/dev/null 2>&1 || { echo "caddy not found in PATH" >&2; exit 1; }
  echo "caddy $(caddy version | awk '{print $1}')"

# STEP 2 — validate the config before touching any state
  mkdir -p "$TLS" "$DATA"
  caddy validate --config "$CONF" >/dev/null 2>&1 || {
    echo "caddy validate failed for $CONF" >&2
    caddy validate --config "$CONF" >&2 || true
    exit 1
  }
  echo "config valid: $CONF"

  up

# STEP 4 — locate the leaf certificate Caddy issued for localhost
  for _ in $(seq 1 60); do
    if [ -s "$LEAF_DIR/$HOST.crt" ] && [ -s "$LEAF_DIR/$HOST.key" ]; then
      break
    fi
    sleep 0.25
  done
  [ -s "$LEAF_DIR/$HOST.crt" ] || { echo "no issued leaf at $LEAF_DIR/$HOST.crt" >&2; exit 1; }
  [ -s "$CA" ] || { echo "no Caddy local root at $CA" >&2; exit 1; }
  [ -s "$INT" ] || { echo "no Caddy intermediate at $INT" >&2; exit 1; }

# STEP 5 — export the leaf, the key, and a verification bundle
  install -m 644 "$LEAF_DIR/$HOST.crt" "$ROOT/server.crt"
  install -m 600 "$LEAF_DIR/$HOST.key" "$ROOT/server.key"
  cat "$LEAF_DIR/$HOST.crt" "$INT" >"$ROOT/server-chain.crt"
  cat "$CA" "$INT" >"$ROOT/local-root-ca.crt"   # root + intermediate: openssl verify builds the chain from one -CAfile

# STEP 6 — never leave the private key readable by others
  chmod 600 "$ROOT/server.key"
  chmod 644 "$ROOT/server.crt" "$ROOT/server-chain.crt" "$ROOT/local-root-ca.crt"

# STEP 7 — stop the instance that this script started
  down

# STEP 8 — print what was produced, then hand over to verify
  echo "server.crt  $(openssl x509 -in "$ROOT/server.crt" -noout -subject -dates | tr '\n' ' ')"
  echo "key mode    $(stat -c %a "$ROOT/server.key")"
  echo "next        scripts/tls-local.sh verify"
}

case "${1:-provision}" in
  provision) provision ;;
  up) up ;;
  down) down ;;
  status) status ;;
  verify) exec bash "$ROOT/tests/tls-local-verify.sh" ;;
  *) echo "usage: $0 {provision|up|down|status|verify}" >&2; exit 2 ;;
esac
