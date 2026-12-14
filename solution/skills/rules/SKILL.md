---
name: rules
description: Show the project rules never-say-it-twice keeps - what was agreed, why, where it applies and where it came from. Use when the user runs /rules or asks what rules or decisions the project has.
argument-hint: "[--open | a folder, file or topic to filter by]"
allowed-tools: Bash(nsit:*)
---

# Show the project rules

!`nsit list $ARGUMENTS`

If the output above is missing, run `nsit list` yourself (or `nsit rules-page --open` when the user asked for `--open`).

**If the user asked for `--open`** (or for a visual, diagram or page view): the output above already says the page was opened, or gives its path. Pass that on in one line and stop. If it shows the text list instead, run `nsit rules-page --open` and pass on its output in one line. Don't describe the page.

**Otherwise** show the list to the user as it is: it is already compact. Don't add a summary of your own.

- If the user named a folder, file or topic ($ARGUMENTS), show only the groups and rules that concern it.
- Add something only if the user asked a question about the rules. Then answer it from the list, quoting the rule ids.
- To change a rule, the user uses /remember. To drop one, they use /forget. Mention this in one line only if they seem to want a change.
- For diagrams of where each rule came from and applies, its history and violations, mention `/rules --open` in one line only if the user seems to want more than the list.
