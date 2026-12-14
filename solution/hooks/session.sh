#!/bin/sh
# SessionStart fast path (design D4, D8, D16, D17, P8, P12). Plain shell: exits at once, adding nothing, unless
# the project has a ledger with active rules. Only then does Node convert a format 1 ledger (once), check expiry
# conditions and anchors, and compare this branch's rules with other local branches (local git and files only). Fails open: no data folder, no ledger, no Node: the session starts untouched.
[ -n "$NSIT_NESTED" ] && exit 0          # inside our own background `claude -p`: nothing to do
[ -n "$CLAUDE_PLUGIN_DATA" ] || exit 0

d=${CLAUDE_PROJECT_DIR:-$PWD}
while [ ! -f "$d/.claude/never-say-it-twice/ledger.json" ]; do
  [ -n "$d" ] || exit 0
  d=${d%/*}
done
root=${d:-/}
# An active rule (format 1 writes `"status": "active"`, format 2 `"status":"active"`), or a ledger newer than this
# plugin, which Node reports in one line ("update the plugin").
grep -qE '"status": ?"active"|"version": ?([3-9]|[1-9][0-9])' "$root/.claude/never-say-it-twice/ledger.json" 2>/dev/null || exit 0

command -v node >/dev/null 2>&1 || exit 0
NSIT_ROOT="$root" node "${0%/*}/session.mjs" 2>/dev/null
exit 0
