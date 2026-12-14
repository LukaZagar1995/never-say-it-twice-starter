# never-say-it-twice

A Claude Code plugin that gives Claude a project memory, so you only have to say a rule once.

You agree something in passing: "we use pnpm here, never npm", or "leave `src/legacy` alone until the redesign is merged". The plugin notices and asks you once to approve it. From then on it keeps the rule with who set it, when and why. It brings the rule back only where it applies and checks it before you commit, push or test. When the rule stops being true, it ends it.

It's built for two things: **speed** (nothing on the hot path calls a model) and **tokens** (rules cost nothing in the session unless they apply).

## Install

You need Claude Code, git, and Node.js 18 or later (used by the hook scripts; without it, the plugin does nothing and never blocks you).

In Claude Code:

```
/plugin marketplace add LukaZagar1995/never-say-it-twice-starter
/plugin install never-say-it-twice@never-say-it-twice
```

Restart Claude Code in your project. There's nothing to configure.

To try it without your own setup, from a clone of this repo:

```bash
./try-plugin ~/some-project
```

## What it does: the six jobs

| Job | How the plugin does it |
|---|---|
| **Remember what was agreed, and why** | A cheap keyword filter spots rule-like sentences in your prompt ("always", "never", "we use", "from now on"…). At the end of the turn, a background Haiku call turns them into rule drafts, and Claude offers them once: **Approve / Review / Don't do anything**. Each approved rule records who set it (as a role: you, Claude, a failed command, a bug fix, a review), the date, the reason, and the branch, commit and ticket key it came from. `/remember` does the same by hand. |
| **Know when a rule stops applying** | A rule can end on a condition a script can check: a branch is merged, a path appears or disappears, a dependency changes. At session start the plugin expires those rules and tells Claude. A *revisit* date asks you "still valid? keep / change / expire" instead of ending the rule. Each rule remembers the paths, names and scripts it mentions. When one of them disappears (a file moved, a script was renamed), the rule is flagged as stale and you pick **repoint / rewrite / expire**. Git's rename detection suggests the repoint. |
| **Apply a rule only where it belongs** | Rules for part of the code are written to `.claude/rules/never-say-it-twice/*.md` with a `paths:` field. Claude Code loads them only when Claude reads or edits a matching file. Only whole-project rules go into `CLAUDE.md`. |
| **Learn from what went wrong** | When a command fails and a different one then works (`npm test` → `pnpm test`), the plugin drafts a lesson and, once you approve it, blocks the failing command from then on. A fix commit (`fix:`, a `fix/…` branch, or "there's a bug") becomes a lesson scoped to the files it touched, with the fix commit as its source, so the same bug doesn't come back. |
| **Keep the instructions clean** | The generated files are rewritten whole from one ledger, never appended to. A new rule that overlaps or contradicts an old one *replaces* it. `/forget` retires a rule, and its history is kept. When several branches or PRs add the same rule, the second push is offered **use theirs / merge into one / keep both / drop mine**, so the duplicate is fixed before merge. |
| **Stop a rule being broken again** | Rules are checked before a **commit**, a **push or PR**, and **local testing**. Local testing means test runners, dev servers, Metro or `xcodebuild`, a simulator or browser-preview tool, or you saying "the feature is done, I'll test it". A broken rule blocks the action, showing the rule, why it exists, where it came from and the offending `file:line`. There are only two ways on: fix the code, or change the rule. There's no bypass flag. After a rule has been broken once, the next attempt is blocked as soon as Claude makes the edit. Rules a script can't check are reviewed by Haiku against the diff, at push or PR only. |

Every change to the rules goes through the same Approve / Review / Don't do anything batch. Nothing is written to your project without your approval.

## Commands

| Command | What it does |
|---|---|
| `/never-say-it-twice:remember <rule>` | Keep a rule. Claude works out where it applies, how long it lasts, and whether it's a reminder or a hard rule, then shows you one line to approve. |
| `/never-say-it-twice:rules [topic]` | Print the current rules, grouped by where they apply. Add `--open` for the visual page: diagrams of every rule with its origin, scope, state, violations and token cost. It's one local HTML file that makes no network calls. |
| `/never-say-it-twice:forget <id or description>` | Retire a rule. It stays in the ledger as history. |
| `/never-say-it-twice:approve-rules` | Go through waiting items one by one. Claude normally offers the batch by itself. |
| `/never-say-it-twice:export-checks` | Make the script-checkable rules work without Claude: writes a standalone check script and a git pre-commit hook, and on request a GitHub Actions workflow (`--ci`) or a git merge driver for the ledger (`--merge-driver`). Asks first. |

The skills call `nsit`, a small command-line tool the plugin puts on the Bash PATH. You can run it yourself too. `nsit` with no arguments lists all its commands; the most useful commands are `nsit list`, `nsit check`, `nsit resolve` (when a merge stops on the rule files) and `nsit pr-summary`.

## What it writes, and where

**In your project.** These files are meant to be committed, so your team shares them:

| Path | What |
|---|---|
| `.claude/never-say-it-twice/ledger.json` | The source of truth: every rule with who (a role), when, why, scope, strength, expiry, check, origin and history. Claude never loads this file. It's sorted, with one rule per line, so branches that add different rules usually merge cleanly. |
| `.claude/never-say-it-twice/events/` | Small add-only files for violations, expiries and revisits. They never conflict in a merge. |
| `CLAUDE.md` | Only a marked block (`<!-- never-say-it-twice:start -->` … `end`) holding the whole-project rules, one line each. Your own text in the file is never touched. |
| `.claude/rules/never-say-it-twice/*.md` | Rules for parts of the code, with `paths:` frontmatter. They load only when Claude works on matching files. |
| `.claude/never-say-it-twice/check.mjs`, your pre-commit hook, and optionally `.github/workflows/…`, `.gitattributes` and `merge-ledger.mjs` | Written only by `/export-checks`, after you approve. An existing hook is kept, with our check put first. Hooks run by hook managers are left alone, and you're told the line to add. |

Teammates who don't use the plugin still get every rule, because Claude Code reads `CLAUDE.md` and `.claude/rules/` on its own. With `/export-checks`, even people who don't use Claude get the scripted checks at commit.

**On your machine only, never committed.** These live in the plugin's data folder (`~/.claude/plugins/data/never-say-it-twice…/`):
- rules waiting for approval;
- violations you haven't approved into the ledger;
- failed commands (masked);
- cached anchors and branch comparisons;
- review results;
- the visual rules page.

## Network calls

The plugin makes two kinds of network call, and nothing else:

1. **Claude, through your own Claude Code login:** a headless `claude -p --model haiku` with no tools, no settings, no MCP servers and no saved session. Secrets are masked before the request is built. It runs:
   - in the background at the end of a turn where you said something rule-like, to draft the rule;
   - when drafting a lesson from a failed command or a fix commit;
   - when drafting a rewrite for a stale rule;
   - at **push / PR only**, to review the diff against rules a script can't check, and to judge whether a rule on another branch is the same as yours or contradicts it.

   It never runs on a prompt, an edit or an ordinary command. If `claude` is missing, fails or times out, the plugin lets everything through.
2. **`git fetch` from your own `origin`**, at push / PR only, to see rules on other pending branches. It uses no GitHub API.

The visual rules page loads nothing from the internet, and its Content-Security-Policy blocks any request.

## Secrets and personal data

Every write to the ledger goes through one filter. It refuses anything that looks like a key, token, password, private key, credentials in a URL, JWT or long random string. It also refuses personal data: email addresses, phone numbers, national ID numbers, IBANs and card numbers. The refusal never repeats the value it found.

"Who" is stored as a role, never a name. The link back to a person is the git branch, commit or ticket key. Failed-command output and conversation snippets are masked before they're stored locally or sent to the model.

## Speed and tokens

Measured on our machine (medians; details per slice in [docs/DESIGN.md](docs/DESIGN.md)):

| Moment | Extra time | Tokens added to the session |
|---|---|---|
| A prompt with no rule-like words | ~9 ms (shell only) | 0 |
| An ordinary shell command | ~8–13 ms | 0 |
| An edit | ~4 ms (~40 ms once a rule is checked at edit time) | 0 |
| Commit, test run or app start (checkpoint) | ~85–90 ms | 0, or ~120 per broken rule when blocked |
| Push / PR | ~15 ms with no rule changes; ~5–7 s when Haiku reviews | 0, or ~120–160 when blocked |
| Session start, nothing to report (20 rules) | ~100 ms | 0 |
| Session start, something expired or went stale | ~125–190 ms, once | at most ~300 |
| A captured rule offered for approval | none (drafted in the background) | ~130 |
| Whole-project rules in `CLAUDE.md` | none | ~15–25 per rule, kept short. Folder rules cost 0 outside their folder. |

The aim is to save more than it costs: no repeated corrections, no repeated failed attempts, and a `CLAUDE.md` that doesn't grow without limit.

## Breaking change in 0.2.0

The ledger format went from 1 to 2: sorted, one rule per line, 8-character ids, events in their own files. 0.2.0 converts an old ledger once, automatically, keeping every rule and id. Commit that change like any other. **Update the plugin on every machine that works on the project**, because 0.1.0 would write the old layout back. From 0.2.0 on, a plugin that finds a newer ledger than it understands leaves it alone and asks to be updated. If you used `/export-checks` with 0.1.0, run it again.

## Developing

```bash
cd solution && npm test               # unit tests (node:test, no dependencies)
claude plugin validate solution        # manifest check
./try-plugin ~/some-project            # Claude in another project with only this plugin
./check                                # repo checks before hand-in
```

- `solution/hooks/`: the hook entry points. Each one is a shell fast path in front of Node.
- `solution/lib/`: the logic.
- `solution/skills/`: the slash commands.
- `solution/bin/nsit`: the command-line tool.
- `docs/DESIGN.md`: every design decision, why it was made, and how each slice was tested and measured.
- `.worklog/`: the work log of how it was built.
