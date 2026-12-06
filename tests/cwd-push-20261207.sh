#!/usr/bin/env bash
#
# tests/cwd-push-20261207.sh — release gate for the cross-directory probe,
# documentation, .gitignore audit and the push to origin/main.
#
# Prints CWD_PUSH_OK only when every requirement is really satisfied.
# Prints a named FAIL line for each failure and exits non-zero.

set -u

cd "$(dirname "$0")/.." || exit 1

fail=0
note() { printf 'FAIL %s\n' "$1"; fail=1; }

PROBE_DIR="workspaces/cwd-probe-20261207"
PROBE_JSON="$PROBE_DIR/probe.json"
DOC="docs/HANDOVER-2026-12-07-CONTEXT-BUDGET.md"

# 1. The probe ran in a different working directory and left real artifacts.
[ -f "$PROBE_JSON" ] || note "probe.json missing"
[ -f "$PROBE_DIR/hello.txt" ] || note "hello.txt missing"
if [ -f "$PROBE_JSON" ]; then
  grep -q '"marker": "CWD_PROBE_OK"' "$PROBE_JSON" || note "CWD_PROBE_OK missing"
  grep -q '"pwd": "/home/sahon/zombiebd/workspaces/cwd-probe-20261207"' "$PROBE_JSON" ||
    note "probe pwd does not match the probe directory"
fi

# 2. The handover document records the probe, the ignore audit and the push.
[ -f "$DOC" ] || note "handover document missing"
if [ -f "$DOC" ]; then
  grep -q 'CWD_AGENT_PROBE_REPORT' "$DOC" || note "CWD_AGENT_PROBE_REPORT missing"
  grep -q 'GITIGNORE_AUDIT_REPORT' "$DOC" || note "GITIGNORE_AUDIT_REPORT missing"
  grep -q 'PUSH_REPORT' "$DOC" || note "PUSH_REPORT missing"
fi

# 3. The runtime/editor paths that must never be pushed.
for entry in 'workspaces/' 'dist.prev/' '.idea/' '*.iml' '.ai/'; do
  grep -qxF "$entry" .gitignore || note ".gitignore missing: $entry"
done

# 4. The repository is real, points at the right remote, and is clean.
[ -d .git ] || note ".git is missing"
origin="$(git remote get-url origin 2>/dev/null || true)"
printf '%s' "$origin" | grep -q 'azurebluezone/zombiebd' || note "origin is not azurebluezone/zombiebd"

if [ -d .git ]; then
  dirty="$(git status --porcelain 2>/dev/null || true)"
  [ -z "$dirty" ] || note "worktree is not clean: $dirty"
  head_sha="$(git rev-parse HEAD 2>/dev/null || true)"
  remote_sha="$(git rev-parse origin/main 2>/dev/null || true)"
  [ -n "$head_sha" ] || note "HEAD is not a commit"
  [ -n "$remote_sha" ] || note "origin/main is missing"
  [ "$head_sha" = "$remote_sha" ] || note "HEAD ($head_sha) != origin/main ($remote_sha)"
fi

if [ "$fail" -ne 0 ]; then
  echo "CWD_PUSH_FAIL"
  exit 1
fi

echo "CWD_PUSH_OK probe=$PROBE_DIR head=$(git rev-parse --short HEAD) origin=$(git remote get-url origin)"
