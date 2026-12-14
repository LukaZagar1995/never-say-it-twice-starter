#!/bin/sh
# PostToolUse ('ok') and PostToolUseFailure ('fail') on Bash (design D18, D4, D8). Plain shell fast path in front
# of lib/lessons.mjs. Never adds context and never blocks: it only records a failure, or marks the turn so the
# Stop hook drafts a lesson in the background. Fails open everywhere (no data folder, no Node: nothing happens).
#   ok:   Node runs only when the command may fix a failure recorded in this session (it names the failed
#         program or one of its family), was a `git commit`, or was piped and its output says it failed.
#   fail: Node runs for a failure worth recording: not interrupted, not an exploratory command (grep, ls…).
[ -n "$NSIT_NESTED" ] && exit 0          # inside our own background `claude -p`: nothing to do
[ -n "$CLAUDE_PLUGIN_DATA" ] || exit 0
F=$CLAUDE_PLUGIN_DATA/failures
mode=$1

IFS= read -r input || [ -n "$input" ] || exit 0
case $input in *'}') ;; *) input="$input
$(cat)" ;; esac

# The command field, roughly (lib/lessons.mjs reads it properly).
cmd=${input#*\"command\":\"}
[ "$cmd" = "$input" ] && { cmd=${input#*\"command\": \"}; [ "$cmd" = "$input" ] && exit 0; }
cmd=${cmd%%\",\"*}

# A merge, pull or rebase that stopped on conflicts (design P11b): if the rule files are among them, Node merges
# them rule by rule at once and tells Claude in a line or two. Nothing else runs for this call.
case $cmd in *git*merge*|*git*pull*|*git*rebase*|*git*cherry-pick*|*git*revert*|*git*stash*)
  case $input in *CONFLICT*)
    command -v node >/dev/null 2>&1 && printf '%s' "$input" | node "${0%/*}/posttool.mjs" "$mode" conflict 2>/dev/null
    exit 0 ;;
  esac ;;
esac

# A piped command (`npm test 2>&1 | tail -40`) exits with the viewer's status: its output may still say it failed.
soft=
if [ "$mode" = ok ]; then
  case $cmd in *'|'*)
    case $input in *ERR*|*' error '*|*'not found'*|*Traceback*|*'No module'*|*ELIFECYCLE*|*'xit code'*|*'status code'*|*'error: un'*) soft=1 ;; esac ;;
  esac
fi

if [ "$mode" = ok ] && [ -z "$soft" ]; then
  case $cmd in *git*commit*) ;; *)
    # No failure recorded in any session: the usual case, nothing to pair with.
    for f in "$F"/*.json; do [ -e "$f" ] || exit 0; break; done
    sid=${input#*\"session_id\":\"}
    [ "$sid" = "$input" ] && { sid=${input#*\"session_id\": \"}; [ "$sid" = "$input" ] && exit 0; }
    sid=${sid%%\"*}
    [ -n "$sid" ] && [ -f "$F/$sid.json" ] || exit 0
    # Only a command naming a program of a failed command's family (npm failed: npm, pnpm, yarn, bun) can pair.
    hit=
    if [ -f "$F/$sid.words" ]; then
      while IFS= read -r w; do
        [ -n "$w" ] && case $cmd in *"$w"*) hit=1; break ;; esac
      done < "$F/$sid.words"
    else hit=1; fi
    [ -n "$hit" ] || exit 0 ;;
  esac
else
  case $input in *'"is_interrupt":true'*|*'"is_interrupt": true'*) exit 0 ;; esac
  # A plain exploratory command (grep finding nothing, ls of a missing path): not a lesson. Compound commands
  # go to Node, which looks at the command doing the work.
  case $cmd in
    *'&&'*|*';'*|*'|'*) ;;
    grep\ *|rg\ *|ls|ls\ *|find\ *|cat\ *|head\ *|tail\ *|wc\ *|which\ *|test\ *|'[ '*|echo\ *|curl\ *|nsit\ *|\
    git\ status*|git\ diff*|git\ log*|git\ show*|git\ fetch*|git\ pull*|git\ push*|git\ rev-parse*|git\ branch*) exit 0 ;;
  esac
fi

command -v node >/dev/null 2>&1 || exit 0
printf '%s' "$input" | node "${0%/*}/posttool.mjs" "$mode" >/dev/null 2>&1
exit 0
