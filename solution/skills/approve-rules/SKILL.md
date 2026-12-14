---
name: approve-rules
description: Offer never-say-it-twice's approval batch as one batch - rules captured from the conversation, recorded rule violations, stale rules (repoint / rewrite / expire), rules due for a revisit (keep / change / expire) and rules another branch also has. Use when a never-say-it-twice hook message says a batch awaits approval, or when the user runs /approve-rules or asks what was captured or which rules are stale.
allowed-tools: Bash(nsit:*)
---

# Offer captured rules for approval

The batch can hold these kinds of item:

- **Captured rules** (`p1`, `p2`…): what looked like project rules in what the user said. Written nowhere, and followed in this session only until the user approves them.
- **Lessons** (also `p1`, `p2`…, shown with `lesson (…) from:`): drafted from what went wrong. A `failed-command` lesson comes from a command that failed while another one for the same job worked; its check blocks the failed command once approved. A `keeps-failing` one asks whether a command that failed twice with no fix found deserves a rule at all. A `bug-fix` lesson comes from a fix commit, is scoped to the files it touched, and names the commit. They are reviewed like captured rules.
- **Recorded violations** (`v1`, `v2`…): times a checkpoint blocked a rule. They already count on this machine (a broken rule is checked at edit time from then on); Approve writes each one into the project as a small event file (`.claude/never-say-it-twice/events/`), so the team sees them too.
- **Stale rules** (`s1`, `s2`…): rules that name a file, folder, identifier or script that moved or went away. The user picks **repoint** (same rule, new place: suggested by git when it saw the move), **rewrite** (a new text; sometimes drafted in the background) or **expire**. Approve applies the suggestion when there is one.
- **Rules to revisit** (`d1`, `d2`…): a rule's revisit date came. Still valid? **keep** / **change** / **expire**. Approve keeps it.
- **Rules another pending branch also adds** (`b1`, `b2`…): this branch adds a rule that another branch or open PR adds too (the same, or a narrower version), or one that contradicts it. The user picks **use theirs** (copy their entry exactly, so both PRs make the identical change and merge without a conflict), **merge** into one wording (the PR summary tells the other branch), **keep both** (never asked again) or **drop mine**. Approve uses theirs. A contradiction blocks the push until one is chosen.
- **Rules that met in a merge** (`c1`, `c2`…): after a merge, two rules from different branches contradict or repeat each other. **Keep A** / **keep B** / **merge** into one wording. Approve leaves them for a choice.

Rules whose agreed end condition was met (a branch merged, a path appeared or went away, a dependency changed) are not in the batch: they expired on their own, and the session-start notice said so.

## 1. Show the batch

Run `nsit pending list` and show its output as it is. If it says nothing is waiting, say so in one line and stop.

## 2. Ask once

Ask one question with the AskUserQuestion tool, header "New rules", question "Keep these as project rules?", with exactly these three options:

- **Approve:** save the rules, write the violations down, apply each stale rule's suggested repoint or rewrite, keep the revisited rules, use the other branch's entry for each `b` item.
- **Review:** go through them one by one.
- **Don't do anything:** drop the rules. Nothing is written; violations stay on this machine only (still counted); stale and revisited rules stay as they are and aren't offered again for 14 days.

If the AskUserQuestion tool isn't available (for example in a headless run), ask the same question in text with the three options, then end your turn and wait for the answer.

Ask this once per batch. If the user ignores it or moves on, don't ask again: the drafts stay pending and are offered once in the next session.

## 3. Act on the answer

- **Approve:** run `nsit pending approve`. Pass on its output in one or two lines.
- **Don't do anything:** run `nsit pending discard`. Stop following those drafts in this session.
- **Review:** for each draft, ask (AskUserQuestion, header the draft's id) Keep / Change / Drop:
  - Keep: note its id.
  - Change: ask what to change (text, why, scope, strength, expiry). Save the changed rule with `nsit add` (JSON on stdin in a quoted heredoc, as the remember skill shows, keeping the draft's `replaces`), then run `nsit pending discard <id>`.
  - Drop: run `nsit pending discard <id>`.
  Then, if violations are waiting, ask one question for all of them: Write to the ledger / Keep on this machine only. Run `nsit pending approve <their v ids>` or `nsit pending discard <their v ids>`.
  For each stale rule, ask (header its id) **Repoint / Rewrite / Expire**:
  - Repoint: `nsit pending repoint <id>` applies git's suggestion. Without one, ask where it moved and run `nsit pending repoint <id> <old path>=<new path>`.
  - Rewrite: show the drafted rewrite if `nsit pending list` has one and ask whether to use it (`nsit pending rewrite <id>`); otherwise ask for the new wording and pass it as rule JSON on stdin (as the remember skill shows): `nsit pending rewrite <id> <<'JSON' … JSON`.
  - Expire: `nsit pending expire <id>`.
  For each rule to revisit, ask **Keep / Change / Expire**: `nsit pending keep <id>`, `nsit pending rewrite <id>` with the changed rule as JSON on stdin, or `nsit pending expire <id>`.
  For each `b` item, ask (header its id) **Use theirs / Merge / Keep both / Drop mine**: `nsit pending theirs <id>`, `nsit pending merge <id>` (the drafted wording `nsit pending list` shows, or `--text "…"` with the user's), `nsit pending both <id>`, `nsit pending drop <id>`. Then commit the ledger change; the PR summary (`nsit pr-summary`) carries the note for the other branch.
  For each `c` item, ask **Keep A / Keep B / Merge**: `nsit pending keep <id> <rule id to keep>` or `nsit pending merge <id> [--text "…"]`; `nsit pending both <id>` if the user wants both.
  At the end run `nsit pending approve <kept ids>` if any were kept, and sum up in one or two lines.

`nsit` refuses secrets and personal data (exit code 2): rephrase without them. Temporary remarks ("for now", "just this once") are never rules: if the user wants one, explain that a rule only changes with a reason, through /remember.

After saving, the `CLAUDE.md` loaded at session start may be out of date: trust `nsit`'s output and follow the saved rules (not the ones they replaced) from now on.
