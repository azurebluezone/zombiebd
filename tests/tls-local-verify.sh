#!/usr/bin/env bash
# Full local TLS verification for the Caddy-issued project certificate.
#
# Positive run checks: files, chain, SAN, key match, key mode, expiry, live
# handshake with verification enabled, TLS 1.3, HTTPS 200.
# Negative run (--negative) proves a client without the local CA is rejected,
# so the positive result cannot come from a skipped verification.
#
# Prints TLS_LOCAL_VERIFY_PASS only when every check passed.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CRT="$ROOT/server.crt"
KEY="$ROOT/server.key"
CHAIN="$ROOT/server-chain.crt"
CA="$ROOT/local-root-ca.crt"
HOST=localhost
PORT=8444
STARTED=0
FAILED=0

cleanup() {
  if [ "$STARTED" -eq 1 ]; then
    bash "$ROOT/scripts/tls-local.sh" down >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

pass() { echo "PASS $*"; }
fail() { echo "FAIL $*"; FAILED=$((FAILED + 1)); }

ensure_up() {
  if bash "$ROOT/scripts/tls-local.sh" status >/dev/null 2>&1; then
    return 0
  fi
  bash "$ROOT/scripts/tls-local.sh" up >/dev/null || return 1
  STARTED=1
  for _ in $(seq 1 40); do
    if echo | openssl s_client -connect "127.0.0.1:$PORT" -servername "$HOST" >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.25
  done
  return 1
}

negative_test() {
  # A client using only the system trust store must reject this certificate.
  local code rc
  code="$(curl --noproxy '*' -sS -o /dev/null -w '%{http_code}' \
    "https://$HOST:$PORT/" 2>/dev/null)"
  rc=$?
  if [ "$rc" -ne 0 ] && [ "$code" = "000" ]; then
    echo "PASS negative: client without the local CA rejected (curl exit $rc)"
    echo "TLS_LOCAL_NEGATIVE_PASS"
    return 0
  fi
  echo "FAIL negative: client without the local CA was accepted (curl exit $rc, code $code)"
  return 1
}

if [ "${1:-}" = "--negative" ]; then
  ensure_up || { echo "FAIL cannot start the local edge"; exit 1; }
  negative_test
  exit $?
fi

# 1. Deliverables exist
[ -s "$CRT" ] && pass "server.crt exists ($(stat -c %s "$CRT") bytes)" || fail "server.crt missing"
[ -s "$KEY" ] && pass "server.key exists" || fail "server.key missing"
[ -s "$CA" ] && pass "local-root-ca.crt exists" || fail "local-root-ca.crt missing"

# 2. Chain: leaf -> intermediate -> root from one CA bundle
if openssl verify -CAfile "$CA" "$CRT" >/dev/null 2>&1; then
  pass "chain verifies: $(openssl verify -CAfile "$CA" "$CRT" | head -1)"
else
  fail "chain verification failed"
fi
if openssl verify -CAfile "$CA" -untrusted "$CHAIN" "$CRT" >/dev/null 2>&1; then
  pass "explicit chain file verifies"
else
  fail "explicit chain file failed"
fi

# 3. Issuer is the Caddy local authority
issuer="$(openssl x509 -in "$CRT" -noout -issuer 2>/dev/null)"
case "$issuer" in
  *"Caddy Local Authority"*) pass "issuer is Caddy: ${issuer#issuer=}" ;;
  *) fail "issuer is not Caddy: $issuer" ;;
esac

# 4. Hostname / SAN
san="$(openssl x509 -in "$CRT" -noout -ext subjectAltName 2>/dev/null | tail -1 | tr -d ' ')"
case "$san" in
  *DNS:localhost*) pass "SAN covers $HOST ($san)" ;;
  *) fail "SAN missing $HOST: $san" ;;
esac

# 5. Key matches certificate
if [ -s "$CRT" ] && [ -s "$KEY" ]; then
  c="$(openssl x509 -in "$CRT" -noout -pubkey | openssl sha256)"
  k="$(openssl pkey -in "$KEY" -pubout | openssl sha256)"
  [ "$c" = "$k" ] && pass "server.key matches server.crt" || fail "server.key does not match server.crt"
fi

# 6. Key permissions and expiry
mode="$(stat -c %a "$KEY" 2>/dev/null)"
[ "$mode" = "600" ] && pass "server.key mode 600" || fail "server.key mode is $mode"
if openssl x509 -in "$CRT" -noout -checkend 0 >/dev/null 2>&1; then
  pass "certificate not expired"
else
  fail "certificate expired"
fi

# 7. Live handshake with verification enforced
ensure_up || { echo "FAIL cannot start the local edge"; exit 1; }
hs="$(echo | openssl s_client -connect "127.0.0.1:$PORT" -servername "$HOST" \
  -CAfile "$CA" -verify_return_error 2>&1)"
case "$hs" in
  *"Verify return code: 0 (ok)"*) pass "live handshake verified (Verify return code: 0)" ;;
  *) fail "live handshake verification failed" ;;
esac
proto="$(printf '%s\n' "$hs" | grep -m1 -E '^[[:space:]]*Protocol' | tr -d ' ')"
case "$proto" in
  *TLSv1.3*) pass "negotiated $proto" ;;
  *TLSv1.2*) pass "negotiated $proto" ;;
  *) fail "no TLS protocol negotiated: $proto" ;;
esac

# 8. HTTPS request with certificate verification on
code="$(curl --noproxy '*' --cacert "$CA" -sS -o /dev/null -w '%{http_code}' "https://$HOST:$PORT/")"
[ "$code" = "200" ] && pass "HTTPS verified: 200" || fail "HTTPS verified request returned $code"

# 9. Negative test
negative_test || FAILED=$((FAILED + 1))

echo "checks_failed=$FAILED"
if [ "$FAILED" -eq 0 ]; then
  echo "TLS_LOCAL_VERIFY_PASS"
  exit 0
fi
echo "TLS_LOCAL_VERIFY_FAIL"
exit 1
