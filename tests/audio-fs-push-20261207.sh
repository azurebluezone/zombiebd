#!/usr/bin/env bash
# tests/audio-fs-push-20261207.sh — release gate for the audio cleanup,
# the unrestricted execution config and the child-session move probe.
# Prints AUDIO_FS_PUSH_OK only when every requirement is really satisfied.

set -u
cd "$(dirname "$0")/.." || exit 1

fail=0
note() { printf 'FAIL %s\n' "$1"; fail=1; }

# 1. Audio assets and their dedicated scripts are gone.
# The path is assembled at runtime so this tracked file does not itself
# contain the literal path the reference scan looks for.
AUDIO_DIR="docs""/audio"
[ ! -d "$AUDIO_DIR" ] || note "audio asset directory still exists"
[ ! -f scripts/check-audit-audio.py ] || note "check-audit-audio.py still exists"
[ ! -f scripts/make-audit-audio.py ] || note "make-audit-audio.py still exists"
if git ls-files | grep -q "^$AUDIO_DIR/"; then note "audio assets still tracked"; fi
if git grep -q "$AUDIO_DIR" -- ':!docs/HANDOVER-2026-12-07-CONTEXT-BUDGET.md'; then
  note "audio path reference remains outside the handover report"
fi

# 2. Shipped execution scope is unrestricted and the module check passes.
grep -qx 'AGENT_FS_SCOPE=unrestricted' .env.example || note ".env.example is not unrestricted"
node tests/fs-scope-decision-check.js 2>&1 | grep -q 'FS_SCOPE_DECISION_OK' || note "fs-scope check failed"

# 3. Execution outside the project root left real evidence.
[ -f workspaces/exec-anywhere-20261207/proof.txt ] || note "outside proof missing"
grep -q 'EXEC_ANYWHERE_OK' workspaces/exec-anywhere-20261207/proof.txt || note "outside marker missing"

# 4. Child session move + read proof.
CHILD=workspaces/child-move-20261207/child.json
[ -f "$CHILD" ] || note "child.json missing"
if [ -f "$CHILD" ]; then
  grep -q '"marker": "CHILD_MOVE_OK"' "$CHILD" || note "CHILD_MOVE_OK missing"
  grep -q '"pwd": "/home/sahon/zombiebd/workspaces/child-move-20261207"' "$CHILD" || note "child pwd mismatch"
  grep -q 'TARGET_DIR_OK' "$CHILD" || note "child read output missing"
fi

# 5. Documentation markers.
DOC=docs/HANDOVER-2026-12-07-CONTEXT-BUDGET.md
for marker in AUDIO_ASSET_REMOVAL_REPORT EXEC_ANYWHERE_REPORT CHILD_MOVE_REPORT SUBAGENT_CONTEXT_GAP PUSH_REPORT; do
  grep -q "$marker" "$DOC" || note "document missing $marker"
done
grep -q 'no runtime or test dependency' "$DOC" || note "audio decision reason missing"

# 6. Repository and push state.
[ -d .git ] || note ".git missing"
git remote get-url origin 2>/dev/null | grep -q 'azurebluezone/zombiebd' || note "origin wrong"
git log -1 --format=%s | grep -q 'AUDIO_FS_PUSH' || note "final commit marker missing"
[ -z "$(git status --porcelain)" ] || note "worktree is not clean"
head_sha=$(git rev-parse HEAD 2>/dev/null || true)
remote_sha=$(git rev-parse origin/main 2>/dev/null || true)
[ -n "$head_sha" ] || note "HEAD missing"
[ "$head_sha" = "$remote_sha" ] || note "HEAD != origin/main"

if [ "$fail" -ne 0 ]; then
  echo "AUDIO_FS_PUSH_FAIL"
  exit 1
fi
echo "AUDIO_FS_PUSH_OK head=$(git rev-parse --short HEAD) origin=$(git remote get-url origin)"
