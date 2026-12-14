---
name: forget
description: Drop a project rule kept by never-say-it-twice, so it no longer applies. Use when the user runs /forget, or says a kept rule is wrong, outdated or no longer wanted.
argument-hint: <rule id, or a description of the rule>
allowed-tools: Bash(nsit:*)
---

# Forget a project rule

The user wants to drop: $ARGUMENTS

1. Run `nsit list --json` and find the rule or rules meant. Match an id such as `r3f9a` exactly, or a description by meaning.
   - If nothing matches, say so and stop.
   - If several match, ask which ones.
2. If the user really wants the rule *changed* rather than dropped (narrower scope, different wording), use the remember skill instead: it replaces the old rule with the new one in one step.
3. Show what will be dropped (the id and text of each rule). Ask with the AskUserQuestion tool, header "Forget", with two options:
   - **Forget:** drop the rule(s) shown.
   - **Don't do anything:** keep them.
4. For each rule, run `nsit forget <id> --reason "<the user's reason, in a few words>"`. Leave out `--reason` if they gave none.
5. Pass on the output in one or two lines.

The rule stays in the ledger as history, marked as retired, and disappears from the generated files.
