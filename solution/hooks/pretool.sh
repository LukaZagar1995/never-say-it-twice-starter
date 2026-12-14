#!/bin/sh
# PreToolUse fast path (design D5, D8, D9, D10b, D11). Usage: pretool.sh bash|edit|tool
# Plain shell, at most one grep: exits at once, allowing the call, unless the project has rules this call could
# break. Node runs only for a checkpoint (commit, push, PR, test run or app start), a command a forbid-command
# rule may match, an edit while some rule is checked at edit time, or a simulator / browser tool.
# Fails open everywhere: no data folder, no ledger, no Node: the call goes through.
[ -n "$NSIT_NESTED" ] && exit 0          # inside our own background `claude -p`: nothing to do
[ -n "$CLAUDE_PLUGIN_DATA" ] || exit 0
LC_ALL=C
mode=$1

# The ledger, walking up from the project folder. No ledger, no rules: nothing to check.
d=${CLAUDE_PROJECT_DIR:-$PWD}
while [ ! -f "$d/.claude/never-say-it-twice/ledger.json" ]; do
  [ -n "$d" ] || exit 0
  d=${d%/*}
done
root=${d:-/}

# The cache lib/checkpoint.mjs writes for this project, named after the root path with every byte other than
# A-Z, a-z, 0-9 as "_" (built here without spawning anything).
k=
r=$root
while [ -n "$r" ]; do
  c=${r%"${r#?}"}
  r=${r#?}
  case $c in [A-Za-z0-9]) k=$k$c ;; *) k=${k}_ ;; esac
done
fast="$CLAUDE_PLUGIN_DATA/fast/$k"

# Stale (the ledger, package.json or Makefile changed since it was written): let Node look; it rewrites it.
need=
if [ ! -f "$fast.flags" ] || [ "$root/.claude/never-say-it-twice/ledger.json" -nt "$fast.flags" ] \
  || [ "$root/package.json" -nt "$fast.flags" ] || [ "$root/Makefile" -nt "$fast.flags" ]; then
  need=1
else
  read -r flags < "$fast.flags" || flags=
  case $mode in
    edit) case " $flags " in *" edit "*) need=1 ;; *) exit 0 ;; esac ;;
    tool) case " $flags " in *" checks "*) need=1 ;; *) exit 0 ;; esac ;;
    bash) [ -s "$fast.bash" ] || exit 0
          read -r re < "$fast.bash" || exit 0 ;;
    *) exit 0 ;;
  esac
fi

IFS= read -r input
case $input in *'}') ;; *) input="$input
$(cat)" ;; esac

# Bash: one grep of the command field against the commands that matter for this project's rules.
if [ -z "$need" ]; then
  printf '%s' "$input" | LC_ALL=C grep -qiE "$re" || exit 0
fi

command -v node >/dev/null 2>&1 || exit 0
printf '%s' "$input" | NSIT_ROOT="$root" node "${0%/*}/pretool.mjs" "$mode" 2>/dev/null
exit 0
