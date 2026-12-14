---
name: remember
description: Keep a project rule or decision so later sessions follow it without being told again. Use when the user runs /remember, or asks to remember something for this project ("remember that…", "from now on…", "in this project we always/never…").
argument-hint: <the rule, in your own words>
allowed-tools: Bash(nsit:*)
---

# Remember a project rule

The user wants this kept as a project rule: $ARGUMENTS

If that is empty, use the decision the user just made in this conversation. If there is none, ask what to remember.

## 1. Read the current rules

Run `nsit list --json`. You'll need the existing rules to avoid duplicates and contradictions.

## 2. Draft the rule

Work out each field from the user's words and the conversation:

- **text:** one imperative line, 20 words at most, specific enough to act on. Example: "Use fetch for HTTP calls; never add axios."
- **why:** the reason behind it, from the conversation, in one short clause. If no reason was given, leave it empty and say so in the preview, so the user can add one.
- **scope.paths:** repo-relative globs the rule is for, such as `["src/api/**"]`. Pick the narrowest scope that is still true. Use `[]` only for rules that really apply everywhere: those are loaded in every session.
- **strength:** `remind` by default. Use `block` only when the user made it a hard rule ("must never", "not allowed").
- **expiry:** `null` unless the user gave an end condition. Then use one of these:
  - `{"kind":"revisit","date":"YYYY-MM-DD"}`: "look at this again in 2 months". It's a reminder, not an end.
  - `{"kind":"branch-merged","branch":"<name>"}`: "until the redesign is merged".
  - `{"kind":"path-exists","path":"<path>"}` or `{"kind":"path-gone","path":"<path>"}`.
  - `{"kind":"dependency","package":"<name>","condition":"present|absent|>=<version>"}`.
- **check:** a check a script can run at commit, push and test time, or `null`. Add one only when a short JavaScript regex catches exactly what the rule forbids, with no false alarms:
  - `{"kind":"forbid-pattern","pattern":"console\\.log\\("}`: must not appear in *added* lines of files in the rule's scope. Example rule: "Use the logger in src/, never console.log".
  - `{"kind":"forbid-command","pattern":"(^|[;&|]\\s*)npm\\s"}`: a Bash command must not match it. Example rule: "Use pnpm, never npm".
  - Add `"flags":"i"` to ignore case. Leave `check` out (`null`) for rules about design, naming or approach: those are "prose rules", reviewed by a model at push / PR time.
- **replaces:** ids of existing rules this one updates, overlaps or contradicts. Two rules that disagree must never both stay. Merge an overlapping rule's content into the new text, then list its id here.

Never put secrets, keys, passwords, names, email addresses or other personal data in any field. The tool refuses them anyway (exit code 2). If it refuses, rephrase without them.

Don't keep temporary remarks such as "for now", "while I debug" or "just this once". Tell the user these aren't kept as rules: the plugin has no temporary or bypass rules. If the user wants a rule changed, the rule itself gets changed, with a reason.

## 3. Preview and ask once

Check the draft with `nsit add --dry-run` (JSON on stdin, as in step 4). Show its output to the user.

Then ask with the AskUserQuestion tool, header "Remember", with exactly these three options:

- **Approve:** save it as shown.
- **Review:** ask which part to change (text, why, scope, strength, expiry), apply the change, and save.
- **Don't do anything:** stop. Nothing is written.

## 4. Save

Pipe the JSON on stdin with a quoted heredoc, so quotes in the text are safe:

```bash
nsit add <<'JSON'
{"text": "...", "why": "...", "scope": {"paths": []}, "strength": "remind", "expiry": null, "check": null, "replaces": []}
JSON
```

Pass on its output in one or two lines. `nsit` adds who, when and the git branch and commit by itself. It then regenerates the `CLAUDE.md` block and the scoped files in `.claude/rules/never-say-it-twice/`. Never edit those generated files by hand. The `CLAUDE.md` you saw when this session started may be out of date now: trust `nsit`'s output, and follow the new rule (not one it replaced) for the rest of this session.
