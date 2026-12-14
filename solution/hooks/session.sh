#!/bin/sh
# SessionStart fast path (design D4, D8, D16, D17). Plain shell: exits at once, adding nothing, unless the
# project has a ledger with active rules. Only then does Node check expiry conditions and anchors (local git and
# files only). Fails open: no data folder, no ledger, no Node: the session starts untouched.
[ -n "$NSIT_NESTED" ] && exit 0          # inside our own background `claude -p`: nothing to do
[ -n "$CLAUDE_PLUGIN_DATA" ] || exit 0

d=${CLAUDE_PROJECT_DIR:-$PWD}
while [ ! -f "$d/.claude/never-say-it-twice/ledger.json" ]; do
  [ -n "$d" ] || exit 0
  d=${d%/*}
done
root=${d:-/}
grep -q '"status": "active"' "$root/.claude/never-say-it-twice/ledger.json" 2>/dev/null || exit 0

command -v node >/dev/null 2>&1 || exit 0
NSIT_ROOT="$root" node "${0%/*}/session.mjs" 2>/dev/null
exit 0
