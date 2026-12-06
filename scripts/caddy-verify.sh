#!/usr/bin/env bash
# Verify the installed edge config against the canonical project render.
# This script runs the comparison itself: a status token produced elsewhere is
# not proof that the two files match.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT" || exit 1

CANON="data/edge/Caddyfile"
SYSTEM="/etc/caddy/Caddyfile"

fail() { echo "CADDY_VERIFY_FAIL $*" >&2; exit 1; }

[ -f "$CANON" ] || fail "missing $CANON"
[ -f "$SYSTEM" ] || fail "missing $SYSTEM"

# 1. Byte comparison is the primary claim; nothing is inferred from headers.
cmp -s "$CANON" "$SYSTEM" || fail "byte comparison failed"
echo "CADDYFILES_IDENTICAL"

# 2. Same line count, with the value printed so the run is auditable.
canon_lines="$(awk 'END { print NR }' "$CANON")"
system_lines="$(awk 'END { print NR }' "$SYSTEM")"
[ -n "$canon_lines" ] && [ "$canon_lines" = "$system_lines" ] \
  || fail "line count differs: $canon_lines vs $system_lines"
echo "CADDYFILE_LINES_EQUAL=$canon_lines"

# 3. Exactly one redirect-control directive on each side.
canon_hits="$(grep -c 'auto_https disable_redirects' "$CANON" || true)"
system_hits="$(grep -c 'auto_https disable_redirects' "$SYSTEM" || true)"
[ "$canon_hits" = "1" ] && [ "$system_hits" = "1" ] \
  || fail "auto_https count: $canon_hits vs $system_hits"
echo "AUTO_HTTPS_PRESENT=2"

# 4. The installed file must be valid for the service that loads it.
caddy validate --config "$SYSTEM" --adapter caddyfile >/dev/null 2>&1 \
  || fail "caddy validate failed"
echo "CADDY_VALIDATE_OK"

echo "CADDY_VERIFY_OK"
