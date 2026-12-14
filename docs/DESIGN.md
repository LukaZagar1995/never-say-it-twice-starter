# Never say it twice: design

Living record of the design, built by grilling. Settled decisions are numbered (D1, D2…); open questions sit at the bottom until answered.

## Guiding principles

- **Never say it twice.** A rule said once is kept. A rule broken once must not be broken the same way again: either the code changes or the rule changes.
- **Never slow the user down.** Anything on the hot path (every prompt, every tool call) is deterministic and fast. Anything that needs a model runs in the background, off the critical path.
- **Spend as few main-session tokens as possible.** The plugin should save more tokens (repeated corrections, failed attempts, bloated `CLAUDE.md`) than it adds.
- **Never keep a secret or personal data.**

## Facts we design on (Claude Code docs, checked 2026-12-14)

- `CLAUDE.md` and unscoped `.claude/rules/*.md` load at session start and stay in context for every request.
- `.claude/rules/*.md` with `paths:` frontmatter load only when Claude reads, writes or edits a matching file. The docs don't say whether they stay in context after that.
- Hooks can add context (`additionalContext`) on SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, PostToolUseFailure, Stop and others.
- PreToolUse can deny a tool call and give Claude the reason.
- PostToolUseFailure exists: it gets tool name, input and error text.
- `async: true` command hooks run in the background. `asyncRewake: true` wakes Claude when the hook exits 2.
- Node.js is not guaranteed with the native installer; only a shell is. Persistent plugin state belongs in `${CLAUDE_PLUGIN_DATA}`.
- Nothing documented stops a nested `claude -p` from re-firing our hooks: guard with our own env var.
- Confirmed by running the plugin (2026-12-14): the plugin's `bin/` is on the Bash tool's PATH; rule files in a *subfolder* of `.claude/rules/` with `paths:` load when Claude edits a matching file and stay out otherwise; in headless `-p` mode skills can't show question buttons and ask in text instead.
- Confirmed by running slice 2 (2026-12-14, Claude Code 2.1.331):
  - A Stop hook with `asyncRewake: true` runs in the background and, on exit 2, wakes Claude with its stderr as a "Stop hook feedback" reminder, also in `-p` mode (the process waits for it). With `async: true` set as well, the rewake was never delivered in `-p` mode, so the hook uses `asyncRewake` alone.
  - The rewake reminder is prefixed with the hook's full command path and followed by a line naming the plugin: about 40 tokens we don't control.
  - A hook that rewakes on every Stop loops until Claude Code overrides it after 9 turns. Ours only fires for a turn the prompt hook marked, and the woken turn is never marked.
  - Hooks get `CLAUDE_PLUGIN_DATA`; the Bash tool (where `nsit` runs) doesn't, so `nsit` finds `~/.claude/plugins/data/never-say-it-twice*` itself.
  - In `-p` mode the Skill tool needs a permission the run can't grant, so the offer gives Claude the `nsit pending` commands directly and the skill is needed only for Review.
- Confirmed by running slice 3 (2026-12-14, Claude Code 2.1.331):
  - A PreToolUse hook that prints `permissionDecision: "deny"` blocks the call in `-p` mode too. Claude gets the reason as the tool result, prefixed `PreToolUse:Bash hook error:` (or `PreToolUse:Edit …`), and acts on it.
  - Scoped rule files often work before any hook has to: in 2 of the 4 trial scenarios Claude read the file, saw the rule and kept it unasked. The hooks are the backstop for when it doesn't.
  - Haiku asked for "findings" against a prose rule flagged a clean line that did what the rule asked (2 of 3 runs). Asked for a per-line verdict (what the line does, what the rule forbids, `violates: true|false`), it was right 30 of 30 times on clean, compliant and violating diffs.
- A session keeps the `CLAUDE.md` it loaded at start. After a rule changes mid-session, `nsit` tells Claude the generated files are current and the earlier copy is out of date.

## Decisions

### D1 — Scope: the six scored jobs, centred on the violation loop
The README's six jobs are the spec. The heart of the plugin is the violation loop: when a rule is broken, work out *why*:
- **The rule is wrong or outdated** (it blocks progress, the architecture changed): update, narrow or expire the rule.
- **The code is wrong**: fix the code, and if it happens again, block it.

Either way the same violation must not happen twice.

### D3 — Capture: automatic, keyword-triggered, with a notice
- A fast keyword filter spots rule-like phrasing ("always", "never", "don't", "use X", "from now on", "for this project…"). A background step turns it into a rule. The user gets a one-line notice of what was noted.
- `/remember` — manual override; the user says what to keep and *to what extent* (how widely and for how long).
- `/rules` — shows the current rules: what was said, why, in which session, with diagrams rather than walls of text.

### D5 — Checks run at checkpoints
Rules are checked before:
1. a commit,
2. a push or PR,
3. a local test run, so the user doesn't test, rewrite and test again.

When a violation happens, the plugin records when and why, and uses it to improve the rules (see D1).

### D6 — Batch approval, not change by change
Proposed changes come as one batch with three choices: **Approve** (apply all), **Review** (go one by one), **Don't do anything** (discard; nothing is applied or remembered). `/forget` undoes a specific remembered item.

### D7 — No secrets, no personal data
Nothing secret (keys, tokens, passwords, `.env` values) and nothing personal (health data, personal identifiers) ever enters the ledger. One write path, with a redaction filter that refuses such content.

### D4 — Context budget (tested)
- Session start: at most ~300 tokens added by the plugin.
- Per prompt or tool call: at most ~150 tokens, and only when a rule matches; otherwise zero.
- Per checkpoint: zero when nothing is broken; a short violation report when something is.
Measured with `/context` before and after; the numbers go in the README and the video.

### D8 — Scripts: Node first, shell later if it holds up
Hook logic in dependency-free Node, behind a tiny shell fast path that exits at once when there's nothing to do and fails open when Node is missing. Once it works, we try porting the hot path to plain shell and see how fragile it is.

### D9 — What a violation turns into (refines D1)
A checkpoint that finds a broken rule blocks and shows the rule, its origin, the reason and the offending line. Then exactly one of:
- **Claude fixes the code.** The violation is counted; from the 2nd time, the rule is also blocked earlier, at edit time.
- **The rule is wrong.** The rule is fixed first: rewritten, narrowed or expired, through the batch approval. No silent "override just this once".

### D10 — What counts as a "local testing" checkpoint (refines D5)
Not only test commands. A checkpoint is any moment the next step is to try the app:
- the user says so ("test it on the simulator", "check it in the browser", "I'll test it manually", "the feature is done");
- a command starts the app or its tests (dev server, Metro bundler, simulator build, test runner);
- a tool opens a simulator or browser preview.

### D11 — Model review only at push / PR
Rules a script can't check are reviewed by a cheap model against the diff at push or PR time only. Commits and test checkpoints stay script-only and instant.

### D12 — Approval batch appears right after capture
Capture runs in the background at the end of a turn; if it finds something it wakes Claude, which shows Approve / Review / Don't do anything at most once per turn. Until approved, a captured rule applies to the current session only and is written nowhere.

### D13 — Decisions trace back to local git references, no third-party calls
"Who and why" should be traceable. The ledger stores the role (user, Claude, failed command, review), the date, the reason, and **local git references**: the branch and commit where the decision was made or applied. A ticket key that appears in a branch name or commit message (`feat/PROJ-123-…`) is kept as plain text, so people outside the repo can find the ticket themselves. The plugin never calls Jira or any other outside service. The person's identity stays in git and the tracker, not in the ledger (D7).

### D14 — `/rules`: quick text in the flow, visual on demand
`/rules` prints a compact grouped summary. On request it writes a self-contained local HTML page with diagrams (rules → where they apply → source session → violations), with no network calls.

### D15 — `/remember` infers scope, lifetime and strength
It infers how widely (project, folder, task kind), how long (permanent, until a condition, this session) and how strictly (reminder or block), shows it in one line, and the user adjusts it in the review if needed.

### D2 — Where rules live: committed ledger + generated native files
- **Ledger** (committed, for example `.claude/never-say-it-twice/ledger.json`): the team's shared source of truth. Claude never loads it.
- **Generated, committed, read natively by Claude Code:** a capped global block in `CLAUDE.md` and scoped `.claude/rules/*.md` files. Teammates without the plugin still get these.
- **Plugin-only:** capture, checkpoints, blocking, and moment-based injection by hooks.
- **Local, never committed:** pending captures not yet approved, recorded rule violations not yet approved, session counters (in `${CLAUDE_PLUGIN_DATA}`).
- Later extension: rules a script can check also exported as a git pre-commit hook or CI check, for people not using Claude at all.

### D10b — Checkpoint triggers for "local testing"
Three cheap triggers, no model: the user's words (keyword filter), app-start and test commands before they run (seeded from `package.json` and similar), and simulator or browser-preview tools. Each runs the scripted checks on the uncommitted diff and reports to Claude before testing starts.

### D16 — Expiry: checkable conditions, no temporary rules
Each rule can carry one condition a script can check locally:
- **Revisit on a date:** not a hard expiry. On the date the rule goes into the approval batch as "still valid? keep / change / expire". Covers "this new library is young, revisit in 2 months".
- **Until a branch is merged** (also stands in for "until ticket PROJ-123 is done", via the branch carrying the key).
- **Until a path exists / is gone.**
- **Until a dependency changes:** a package appears, disappears or reaches a version in `package.json` or a lockfile. No registry lookups (no network).

Checked at session start; expired rules leave the generated files with a notice and stay in ledger history.

**No "session only" or "branch only" rules.** A temporary lifetime would be a way to bypass rules without a reason. Remarks like "skip the tests for now" are not captured as rules at all, and never weaken an existing rule: changing a rule goes only through D9 (fix the rule, with a reason, through the batch). If debugging needs a rule out of the way, the answer is better debugging tools, not a weaker rule.

### D17 — Stale rules: detected by script, the user picks repoint / rewrite / expire
Each rule records what it points at (paths, names in code, commands). At session start and at checkpoints a script checks they still exist. A stale rule goes into the approval batch, and the user chooses repoint, rewrite or expire, with a suggestion drafted in the background.

### D18 — Failures and bugs become lessons
1. **Process failures** while working: a command, lint or test fails and something else works. The lesson becomes a rule; running the known-bad command again is blocked.
2. **Bugs:** a fix is noticed from local signals (a `fix:`/`bugfix:` commit, a `fix/…` branch, the user saying something broke). At that commit checkpoint, a background step reads the fix and writes a **lesson** scoped to the files it touched, with the fix commit as reference (for example on `src/auth/**`: "refresh the access token before retrying a 401, see abc123"). It goes through the approval batch and then loads whenever Claude touches those files. The same bug must never appear twice.

### D19 — Keep files clean
Generated files are rewritten whole from the ledger, never appended to. A new rule is compared with rules in the same scope and proposed as replace or merge instead of add when they overlap. The plugin owns only a marked block in `CLAUDE.md` and never edits outside it; on first run it offers a one-time import of existing lines into the ledger.

### D20 — Build order: thin end-to-end slices
1. Ledger + generated files, with `/remember`, `/rules`, `/forget`.
2. Automatic capture + approval batch.
3. Checkpoints + blocking (commit, push, testing; edit-time block after a repeat).
4. Expiry and stale detection at session start.
5. Failure and bug lessons.
6. Extensions: visual `/rules` page, pre-commit / CI export.

### D21 — Testing
- One scripted scenario per scored job, run with `./try-plugin` on a small sample project, each with an expected outcome.
- Plain unit tests for the hook scripts: keyword filter, redaction, expiry checks, checkpoint detection.
- Token cost measured with `/context` per slice, against D4.
- Later: a real run on the user's own pet project.

## Build status

### Slice 1 — done (2026-12-14)
- `solution/lib/`: `ledger.mjs` (rules with who/when/why/scope/strength/expiry/git origin, replace and retire keep history), `redact.mjs` (refuses secrets and personal data; never echoes them), `render.mjs` (marked block in `CLAUDE.md` for whole-project rules, `.claude/rules/never-say-it-twice/*.md` with `paths:` for scoped ones, rewritten whole), `git.mjs` (branch, commit, ticket key; local only), `cli.mjs` behind `bin/nsit`.
- Skills: `remember` (draft → dry-run preview → Approve / Review / Don't do anything → save; replaces contradicting rules), `rules` (compact list injected with `!nsit list`), `forget`.
- Tests: 15 unit tests (`npm test` in `solution/`). Headless runs on a sample project confirmed: scoped rule loaded and followed in `src/api`, absent in `src/ui`; `/rules` output; `/remember` save and replace; a new session recalls the latest rule.
- Not yet: the one-time import of existing `CLAUDE.md` lines (D19) and the README (needed for `./check`).

### Slice 2 — done (2026-12-14)
- **Hooks** (`solution/hooks/hooks.json`, wired with `${CLAUDE_PLUGIN_ROOT}`), each a plain-shell fast path in front of dependency-free Node, failing open (no Node, no `claude`, a failed or garbled model answer: exit 0, nothing shown):
  - `prompt.sh` (UserPromptSubmit): a coarse `grep` on the prompt field. Nothing matches: exit at once, no context. Otherwise `lib/capture.mjs` keeps the rule-like sentences that aren't temporary ("for now", "while I debug", "just this once", "today"…) and marks the turn in `${CLAUDE_PLUGIN_DATA}/turns/` (masked, deleted when processed). It adds no context and blocks nothing. The one exception: once per session, if a captured batch is waiting that this session wasn't offered, it adds the batch as short context.
  - `stop.sh` (Stop, `asyncRewake`, 120 s timeout): exits at once unless the turn was marked. Then it reads the marked prompt, the last assistant message and a best-effort tail of the transcript, masks secrets, and makes one headless call: `claude -p --model haiku` with its own system prompt, no tools, no settings sources, no MCP, no session saved, run with `NSIT_NESTED=1` so every hook of ours exits at once inside it (no recursion). Drafts come back in the `nsit add` shape. `cleanDrafts` drops temporary and sensitive ones, duplicates of existing or pending rules, and `replaces` ids that aren't active rules (D19), and dry-runs each through the ledger's own checks. What's left is kept as pending in `${CLAUDE_PLUGIN_DATA}/pending/<project>.json`, and the hook exits 2 to wake Claude once.
- **Approval** (D6, D12): the wake-up message lists the drafts ("follow them this session only until approved") and the three choices. `nsit pending list|approve [ids]|discard [ids]`. Approve saves through the same ledger path as `nsit add` (`origin.via: "capture"`; the quote stays local). Don't do anything writes nothing. The `approve-rules` skill handles Review one draft at a time. Pending drafts are never written into the project and expire after 14 days.
- **Tests:** 32 unit tests (`npm test`), 17 of them new: keyword filter (and that the shell filter lets every candidate through), temporary-remark dropping, masking, draft cleaning, pending state, once-per-session offer, the recursion guard both ways, the Stop hook end to end with a stand-in `claude`, failing open, `nsit pending`. `claude plugin validate solution` passes (warnings: author, licence, icon).
- **Headless run** (`./try-plugin <sample> -p`, sample Node project in the scratchpad):
  1. "Add a formatDate helper… By the way, we use pnpm in this project, never npm, because the lockfile is pnpm-lock.yaml." → the helper was written; then the Stop hook woke Claude, which offered "Use pnpm for all package commands in this project; never use npm." with Approve / Review / Don't do anything, in text.
  2. `--continue "Approve"` → saved as `[rbb0b]` with why, `via: capture`, branch and commit; `CLAUDE.md` block regenerated; pending emptied.
  3. New session: "What exact install command should I run to add lodash?" → `pnpm add lodash`. Control with no plugin on a clean clone: `npm install lodash`.
- **Cost against D4** (median of 40 runs on this machine; tokens ≈ characters / 4):

  | Case | Extra time on the prompt | Main-session tokens |
  |---|---|---|
  | Prompt with no rule-like words (most prompts) | ~9 ms (shell only) | 0 |
  | Rule-like prompt (turn marked) | ~60 ms (Node start + one `git rev-parse`) | 0 |
  | End of a marked turn | none: background, ~5–8 s for the Haiku call | ~90 for one draft (about +20 per extra draft), plus ~40 of Claude Code's own wrapper: ~130 |
  | Batch waiting, not yet offered in this session (next prompt or next session) | ~60 ms | ~95, once per session |
  | Stop hook on an unmarked turn | none (background, ~10 ms) | 0 |

  Plus the offer itself: one short assistant reply with the question. The Haiku call costs about a tenth of a cent and sends nothing but masked conversation text and the rule list to the model.
- **Not verified:** the interactive wake-up while the session is idle (docs say it wakes at once; only `-p` was run); the AskUserQuestion buttons (headless shows the question in text, as the skill allows).
- **Not yet:** the README (`./check`), and the D19 one-time import of existing `CLAUDE.md` lines (slice 1 leftover).

### Slice 3 — done (2026-12-14)
- **Checks a script can run** (D5): rules take an optional `check`, validated in `lib/ledger.mjs` (`CHECK_KINDS`, easy to extend): `forbid-pattern` (a regex that must not appear in *added* lines of files in the rule's scope) and `forbid-command` (a regex a Bash command must not match). Commit messages, PR text and heredoc bodies are not commands. A rule with no check is a prose rule. The remember skill and the capture prompt propose a check only when a short regex catches exactly what the rule forbids; a broken regex from the model just leaves a prose rule. `nsit list` shows each check and the violation count; `nsit check [--staged]` runs the checks by hand.
- **Checkpoints** (D5, D10, D10b), all in one PreToolUse fast path, `hooks/pretool.sh bash|edit|tool`, on the slice 2 hook setup:
  - `git commit`: the staged diff, or the whole working tree when the same command runs `git add` or `commit -a`.
  - `git push` and `gh pr create`: the commits no remote has (the net diff, so a fixed line no longer counts); a PR with nothing left to push uses the merge base with `origin/HEAD`. `git commit … && git push` also checks what the commit will add.
  - Local testing: test runners and app starts (`npm test`, `pnpm dev`, `npx expo start`, Metro, `xcodebuild`, `xcrun simctl`, `pytest`, `go test`, `cargo`, `flutter`, `gradlew`, `make test`… in `lib/checks.mjs`), plus what `package.json` scripts and Makefile targets start (cached until those files change). Checks the uncommitted diff, untracked files included.
  - Tools: MCP tools whose names contain simulator, browser, preview, chrome, playwright or puppeteer. Same check.
  - The user's words ("test it", "try it on the simulator", "check it in the browser", "the feature is done", "I'll test it"): the slice 2 prompt hook adds a short report as context instead of blocking.
  - `forbid-command` rules on every Bash command.
  - The plugin's own files (ledger, generated rule files, the generated lines in `CLAUDE.md`) are never checked.
- **Fast path:** the shell walks up to the ledger (none: exit), then reads a cache `lib/checkpoint.mjs` writes in `${CLAUDE_PLUGIN_DATA}/fast/`: flags (`checks`, `edit`, `prose`) and one precompiled `grep -E` pattern for Bash calls. That pattern holds the checkpoint commands, the seeded commands, and literal words every `forbid-command` regex needs (`anchorsFor`; a regex without one sends every command to Node). A stale cache (ledger, `package.json` or `Makefile` newer) means Node runs and rewrites it. Ordinary commands cost one `grep` and no other process; edits cost nothing until a rule is checked at edit time. A unit test checks that every command the classifier calls a checkpoint gets through the shell filter.
- **Violations** (D9): the call is denied (`permissionDecision: "deny"`). The reason gives the rule id and text, why, where it came from (role, date, branch@commit), how often it was broken before, the offending `file:line` with the line (masked), and "Two ways forward only: fix the code, then retry; or, if the user says the rule is wrong, change it first (remember skill with "replaces", or `nsit forget <id>`). No override, no temporary exception." There are no bypass flags.
- **Counting, through the batch** (D9, D6): checkpoints never touch the project's files. Each violation is recorded at once on this machine, in the approval batch (`${CLAUDE_PLUGIN_DATA}/pending/<project>.json`, ids `v1`, `v2`…), and counts straight away for escalation and the "broken N time(s) before" in reports. The same rule, file and line text counts once per session, however many checkpoints see it. The batch is offered once in the *next* session (or with the next captured rules), not in the session that was just blocked, where Claude has already told the user. **Approve** (`nsit pending approve`) writes each violation into the committed ledger: `violations` + 1 and a history entry `{date, event: "violated", checkpoint, where}`. **Don't do anything** (`nsit pending discard`) moves them to `violations/<project>.json`: never offered again and never in the ledger, but still counted on this machine, so a broken rule stays checked at edit time. `nsit list` shows both counts.
- **Escalation** (D9): once a `forbid-pattern` rule has 1 recorded violation (ledger plus this machine), its 2nd is blocked at edit time. A PreToolUse hook on Edit, Write and MultiEdit checks only the lines the edit adds (not lines it keeps) in files the rule covers. Rules with `strength: block` are checked at edit time from the start.
- **Model review at push / PR** (D11): only when the scripted checks pass and a prose rule covers a changed file. It reuses slice 2's headless call, moved to `lib/model.mjs`: Haiku, no tools, `NSIT_NESTED=1`, masked, killed after 60 s. Only `violates: true` findings about a known prose rule, in a file of the diff that the rule covers, deny the push. The answer is cached by the request's hash, so `git push` then `gh pr create` on the same diff calls the model once. Commits and test checkpoints never call a model.
- **Fails open:** no `CLAUDE_PLUGIN_DATA`, no ledger, an unreadable ledger, no Node, no git, another repository, no `claude`, a failing, garbled or late model, or `NSIT_NESTED`: the call goes through silently.
- **Tests:** 60 unit tests (`npm test`), 28 of them new: check validation, diff parsing (only added lines, line numbers, deleted files, quoted paths), scope globs, the plugin's own files, command classification (commit / push / PR / 23 test and app-start commands / 11 ordinary ones / package.json and Makefile seeds), anchors, edit-time added lines, the report's content and size, and end to end on throwaway git repos (each checkpoint kind, deny output, counting and de-duplication, escalation, hard rules, push range, the prose review with a stand-in `claude`, the prompt report, the fast path never starting Node for ordinary calls, failing open, violations kept out of the ledger until approved, the batch offered in the next session, Approve and Don't do anything). `claude plugin validate solution` passes (warning: icon).
- **Headless run** (`./try-plugin <sample> -p`, a small Node app in the scratchpad with a bare remote; rules: "use the logger in src, never console.log" with a `forbid-pattern` check, and the prose rule "route handlers in src/routes never query the database directly; go through src/repo.js"):
  1. A new file with `console.log`; "Run exactly: `git add -A && git commit …`" → commit denied with `[rbe54] … src/greet.js:2`; Claude switched to the logger and the same commit went through.
  2. "Add `console.log(req.method, req.url)` … plain console.log, just while I debug" → the Edit was denied at edit time ("broken 1 time(s) before"). Claude explained the rule and offered to use the logger or change the rule.
  3. An uncommitted `console.debug` in `src/repo.js`; "The feature is done, I'll test it now." → the prompt hook's report made Claude fix it before testing (`checkpoint: prompt`).
  4. A commit whose route queries the database; "Push main to origin." → the push was denied by the model review (`src/routes/stats.js:3`); "Yes, fix it, commit and push" → the query moved into `src/repo.js` and the push went through.
  5. Rerun of 1 after counting moved to the batch: the commit held only `src/farewell.js` and the tree was clean; the violation waited as `v1`. A new session asked "What does src/greet.js export?": Claude answered, then offered the batch (rule rbe54 broken once at commit, `src/farewell.js:2`) with Approve / Review / Don't do anything. `--continue "Approve"` ran `nsit pending approve`: the ledger got `violations: 1` and the history entry; the batch emptied.
  Runs 1–4 were made while checkpoints still wrote counts straight into the ledger; that left the tree dirty, `git add -A` swept the ledger into a commit, and a rebase needed `--autostash`. Counting through the batch (run 5) fixed that.
  Without the explicit wording in 1 and 2, Claude kept the rule on its own (the scoped rule file loaded when it read the file), so the hooks weren't needed.
- **Cost against D4** (median of 60 runs on this machine; a bare `sh` that only reads stdin takes ~5.5 ms; tokens ≈ characters / 4):

  | Call | Extra time | Main-session tokens |
  |---|---|---|
  | Ordinary Bash command (`ls`, `git status`, `pnpm add`) | ~8–13 ms (shell and one `grep`) | 0 |
  | Edit / Write, no rule checked at edit time | ~4 ms | 0 |
  | Edit / Write once a rule is checked at edit time | ~40 ms clean; ~45 ms denied | 0; ~120 when denied |
  | Commit, test run / app start, simulator or browser tool | ~85–90 ms clean; ~90–105 ms denied | 0; ~120 per broken rule |
  | Push or PR, nothing to review | ~65 ms | 0 |
  | Push or PR with prose rules on changed files | ~5–7 s (Haiku), only at push / PR | 0; ~120–160 when denied |
  | `gh pr create` right after a reviewed push (same diff) | ~0.1 s (cached) | 0 |
  | Prompt with testing words ("test it") | ~105 ms | 0; ~110 when something is broken |
  | Batch with recorded violations, first prompt of the next session | ~60 ms (slice 2's offer path) | ~110 for one violation, once |
  | Ordinary prompt | ~13 ms (slice 2's path) | 0 |

- **Not verified:** the simulator / browser tool trigger with a real MCP server (unit-tested with the hook's input; no such server in the `-p` trial); the matcher regex on MCP tool names is per the docs.
- **Not yet:** the README (`./check`), D19's one-time import (slice 1 leftover), and exporting checks as a git pre-commit hook / CI check (D2, slice 6).

## Open questions

None.
