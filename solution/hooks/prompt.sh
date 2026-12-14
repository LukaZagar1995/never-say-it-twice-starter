#!/bin/sh
# UserPromptSubmit fast path (design D3, D8, D10). Plain shell: exits at once, adding nothing, unless the prompt
# has rule-like words, says something broke (a later commit is then a bug fix, D18), a captured batch is waiting,
# or the user is about to test in a project with rules.
# Only then does Node run. Never blocks the prompt.
[ -n "$NSIT_NESTED" ] && exit 0          # inside our own background `claude -p`: nothing to do
[ -n "$CLAUDE_PLUGIN_DATA" ] || exit 0
input=$(cat) || exit 0

# A captured batch is waiting, and this session's id isn't in it yet (it hasn't been offered here).
waiting=
for f in "$CLAUDE_PLUGIN_DATA"/pending/*.json; do [ -e "$f" ] && waiting=1; break; done
if [ -n "$waiting" ]; then
  sid=$(printf '%s' "$input" | grep -oE '"session_id" *: *"[A-Za-z0-9_-]+"' | head -n 1 | sed 's/.*"\([A-Za-z0-9_-]*\)"$/\1/')
  [ -n "$sid" ] && grep -qF "\"$sid\"" "$CLAUDE_PLUGIN_DATA"/pending/*.json 2>/dev/null && waiting=
fi

if [ -z "$waiting" ]; then
  prompt=$(printf '%s' "$input" | grep -oE '"prompt" *: *"([^"\\]|\\.)*"')
  # Coarse filter on the prompt field only; lib/capture.mjs makes the precise decision.
  if ! printf '%s' "$prompt" | LC_ALL=C grep -qiE \
    "always|never|don.{0,3}t|do not|from (now|here) on|going forward|this (project|repo|codebase|code base|app|monorepo)|our (project|repo|codebase|code base|app|monorepo)|we (use|prefer|avoid|stick|keep)|our (convention|rule|standard|style)|instead of|prefer|avoid|stop using|make sure|must|remember (that|to)|(^|[^a-z])use [a-z]|(^|[^a-z])bugs?([^a-z]|$)|broke|regression|(stopped|not) working"; then
    # About to test ("test it", "the feature is done")? Only matters when the project has rules (design D10).
    d=${CLAUDE_PROJECT_DIR:-$PWD}
    while [ ! -f "$d/.claude/never-say-it-twice/ledger.json" ]; do
      [ -n "$d" ] || exit 0
      d=${d%/*}
    done
    printf '%s' "$prompt" | LC_ALL=C grep -qiE \
      "test|try|check|simulator|emulator|browser|device|phone|done|ready|finished|complete|launch|spin up|(run|start|open) the" \
      || exit 0
  fi
fi

command -v node >/dev/null 2>&1 || exit 0
printf '%s' "$input" | node "$(dirname "$0")/prompt.mjs" 2>/dev/null
exit 0
