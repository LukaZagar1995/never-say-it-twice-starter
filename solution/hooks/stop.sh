#!/bin/sh
# Stop fast path (design D3, D12). Runs in the background (async + asyncRewake). Exits at once unless this
# turn was marked by hooks/prompt.sh; only then does Node run the model call. Exit 2 wakes Claude.
[ -n "$NSIT_NESTED" ] && exit 0          # recursion guard: our own background `claude -p`
[ -n "$CLAUDE_PLUGIN_DATA" ] || exit 0
[ -d "$CLAUDE_PLUGIN_DATA/turns" ] || exit 0
input=$(cat) || exit 0
sid=$(printf '%s' "$input" | grep -oE '"session_id" *: *"[A-Za-z0-9_-]+"' | head -n 1 | sed 's/.*"\([A-Za-z0-9_-]*\)"$/\1/')
[ -n "$sid" ] && [ -f "$CLAUDE_PLUGIN_DATA/turns/$sid.json" ] || exit 0

command -v node >/dev/null 2>&1 || exit 0
printf '%s' "$input" | node "$(dirname "$0")/stop.mjs"
[ $? -eq 2 ] && exit 2
exit 0
