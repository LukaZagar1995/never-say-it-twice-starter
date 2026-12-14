---
name: approve-rules
description: Offer the project rules never-say-it-twice captured from the conversation for approval, as one batch. Use when a never-say-it-twice hook message says captured rules wait for approval, or when the user runs /approve-rules or asks what was captured.
allowed-tools: Bash(nsit:*)
---

# Offer captured rules for approval

never-say-it-twice noticed what looked like project rules in what the user said. They are pending: written nowhere, and followed in this session only until the user approves them.

## 1. Show the batch

Run `nsit pending list` and show its output as it is. If it says nothing is waiting, say so in one line and stop.

## 2. Ask once

Ask one question with the AskUserQuestion tool, header "New rules", question "Keep these as project rules?", with exactly these three options:

- **Approve:** save them all.
- **Review:** go through them one by one.
- **Don't do anything:** drop them. Nothing is written.

If the AskUserQuestion tool isn't available (for example in a headless run), ask the same question in text with the three options, then end your turn and wait for the answer.

Ask this once per batch. If the user ignores it or moves on, don't ask again: the drafts stay pending and are offered once in the next session.

## 3. Act on the answer

- **Approve:** run `nsit pending approve`. Pass on its output in one or two lines.
- **Don't do anything:** run `nsit pending discard`. Stop following those drafts in this session.
- **Review:** for each draft, ask (AskUserQuestion, header the draft's id) Keep / Change / Drop:
  - Keep: note its id.
  - Change: ask what to change (text, why, scope, strength, expiry). Save the changed rule with `nsit add` (JSON on stdin in a quoted heredoc, as the remember skill shows, keeping the draft's `replaces`), then run `nsit pending discard <id>`.
  - Drop: run `nsit pending discard <id>`.
  At the end run `nsit pending approve <kept ids>` if any were kept, and sum up in one or two lines.

`nsit` refuses secrets and personal data (exit code 2): rephrase without them. Temporary remarks ("for now", "just this once") are never rules: if the user wants one, explain that a rule only changes with a reason, through /remember.

After saving, the `CLAUDE.md` loaded at session start may be out of date: trust `nsit`'s output and follow the saved rules (not the ones they replaced) from now on.
