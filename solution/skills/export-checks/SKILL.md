---
name: export-checks
description: Make the project's script-checkable rules hold without Claude - a dependency-free check script, a git pre-commit hook that runs it, and on request a GitHub Actions check for pull requests. Use when the user runs /export-checks or asks for a pre-commit hook or CI check for the agreed rules.
argument-hint: "[--ci] [--merge-driver]"
disable-model-invocation: true
allowed-tools: Bash(nsit:*)
---

# Export the rules as checks that work without Claude

Arguments: $ARGUMENTS. Add `--ci` below only if they include `--ci` or the user asked for a CI or GitHub Actions check. Add `--merge-driver` only if they include it or the user asked for a git merge driver for the rules ledger (it merges `ledger.json` rule by rule, so two branches' rules never conflict in git; it needs a line in `.gitattributes` and this clone's git config).

## 1. Preview

Run `nsit export-checks` (with `--ci` if asked). It writes nothing. Show its output as it is: what would be written, which rules are checked without Claude, and which are "not checkable without Claude".

If the hook line says "not installed" (a hook manager owns it, or the hook isn't a shell script), say so plainly: the script is still written, and the output gives the line to add by hand.

## 2. Ask once

Ask with the AskUserQuestion tool, header "Export checks", question "Write these files?", with exactly two options:

- **Approve:** write the script and install the hook as shown.
- **Don't do anything:** stop. Nothing is written.

If the AskUserQuestion tool isn't available (for example in a headless run), ask the same question in text with the two options, then end your turn and wait for the answer.

## 3. Write

On Approve run `nsit export-checks --apply` (with `--ci` and `--merge-driver` if they were in the preview). Pass on its output in two or three lines, including what to commit.

Don't edit the generated script or the hook yourself. New rules with a pattern check apply without exporting again: the script reads the committed ledger each time. `nsit export-checks --remove` takes our part out of the hook.
