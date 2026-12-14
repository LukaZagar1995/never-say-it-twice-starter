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
- Confirmed by running slice 4 (2026-12-14, Claude Code 2.1.331):
  - A SessionStart command hook's `additionalContext` reaches Claude in `-p` mode, and Claude relays a one-line notice in its first answer.
  - A PreToolUse hook that prints only `additionalContext` (no `permissionDecision`) lets the call run and gives Claude the note in `-p` mode. Claude acted on it after the commit.
  - A scoped rule file deleted by the SessionStart hook never loads in that session.
  - In `-p` mode `nsit` runs only with `--allowedTools "Bash(nsit:*)"`. Without it, Claude asks for the permission and stops. An interactive user approves it at the prompt.

- Confirmed by running slice 5 (2026-12-14, Claude Code 2.1.331):
  - A Bash command that exits non-zero fires `PostToolUseFailure` with `error: "Exit code N\n<output>"` and `is_interrupt`. One that exits 0 fires `PostToolUse` with `tool_response: {stdout, stderr, interrupted}`.
  - Claude often pipes a command into a viewer (`npm test 2>&1 | tail -40`). The pipeline then exits 0, so `PostToolUseFailure` never fires: the output has to be read.
  - Claude chains extra steps around the real command: `ls && cat package.json; npm test 2>&1 | tail -40`, or `git add … && git commit … && git log --oneline -1`. The last segment isn't always the one that did the work.
  - Without a git identity, Claude either commits with `git -c user.name="…" -c user.email=… commit` or stops and asks. Slice 3's command classifier split the quoted name and missed that commit (fixed in slice 5).
  - In `-p` mode Claude approves or discards single items only when it can find the per-id syntax (`nsit pending help`, or the offer itself). The Skill tool is still blocked there.

- Confirmed by running slice 6 (2026-12-14, Claude Code 2.1.331):
  - The Bash tool gets `CLAUDE_CODE_SESSION_ID`, the same id `claude -p --output-format json` reports as `session_id`. `nsit` reads it to record where a rule was agreed.
  - `$ARGUMENTS` is filled in before a skill's `` !`command` `` runs: `/rules --open` ran `nsit list --open` in the injection and answered in one turn with no tool call.
  - `--allowedTools "Bash(nsit:*)"` doesn't cover a heredoc (`nsit add <<'JSON'`) in `-p` mode: the call was denied. `nsit add --json '…'` was allowed.
  - A skill with `disable-model-invocation: true` still runs when the user types it in `-p` mode.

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

### Slice 4 — done (2026-12-14)
- **Session start** (`hooks/session.sh`, SessionStart, command type): a plain-shell fast path exits at once without a data folder, without a ledger, or with no active rule. Otherwise `lib/session.mjs` runs local checks only: git and the files on disk, no network, no model. It fails open: no Node, no git, a broken ledger or any error means the session starts untouched. It adds nothing when nothing expired, went stale or is due.
- **Expiry** (D16, `lib/expiry.mjs`). Expiry is automatic, because the condition was approved with the rule. The rule is marked `expired` with a history entry (`expiry condition met: …`), the generated files are regenerated, and Claude gets a one-line notice: the rule no longer applies, and a `CLAUDE.md` copy loaded earlier in the session is out of date. "Unsure" never expires anything.
  - `branch-merged`: the default branch comes from `origin/HEAD`, else main / master, local and `origin/`. The branch's tip must be reachable from it (`for-each-ref --merged`, `merge-base --is-ancestor`). There must also be evidence of real work: a merge commit that merged that tip in, or an earlier session start that saw the branch ahead (tips kept in `${CLAUDE_PLUGIN_DATA}/branches/`). A branch made with no commits yet doesn't count. A branch deleted after merging counts when its remembered tip, or the tip named by a `Merge branch '…'` / `Merge pull request … from …/<branch>` commit, is reachable. A squash merge, or a fast-forward no session saw coming, is unsure.
  - `path-exists` / `path-gone`: the file or folder, or a glob over the tracked and untracked files.
  - `dependency`: `present`, `absent` or `>=<version>` (validated in the ledger), from `package.json` and the lockfile (`package-lock.json`, `npm-shrinkwrap.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock`). The locked version wins over the range's lowest version. Unclear ranges (`latest`, URLs, unions) and an unreadable `package.json` are unsure.
  - `revisit`: not an expiry. On the date the rule goes into the batch: still valid? keep / change / expire.
- **Anchors** (D17, `lib/anchors.mjs`): recorded when a rule is saved (`nsit add`, Approve, a repoint or rewrite). They cover scope globs; file paths (backticked or path-like); identifiers (backticked, or code-shaped words such as `fetchJson` and `with_auth`); and scripts and targets (`npm run x`, `pnpm x`, `yarn x`, `bun x`, `make x`; package-manager built-ins excluded).
  - Only what exists at save time becomes an anchor, so what a rule bans or plans for is not one.
  - Identifiers in a "never / don't / instead of" clause, or matched by the rule's own check, are left out. A banned name leaving the code is the rule working.
  - Rules saved before slice 4 get anchors at their first session start (backfill: one ledger write, metadata only).
- **Stale detection**: at session start the anchors are checked by script with four git calls in all: one `ls-files`, one `git grep -F -w` for every identifier of every rule, and two `for-each-ref`. A glob must still match a file, a path must exist, an identifier must appear in the rule's scope, and a script or target must still be in `package.json` or the `Makefile`. The plugin's own files and `CLAUDE.md` don't count, since they name the identifiers.
  - A rule with a missing anchor becomes a stale item in the batch (`s1`…).
  - The repoint is suggested by script when git saw the move: committed renames (`git log -M --diff-filter=R`), uncommitted ones (`git diff -M HEAD`, so a staged `git mv` counts), a moved folder for a scope glob, else the one file elsewhere with the same name.
  - Without a scripted suggestion, a detached background process (`hooks/redraft.mjs` → `lib/redraft.mjs`) asks Haiku for a rewrite through the slice 2 model helper (no tools, masked input, `NSIT_NESTED`). The request names where git saw the path move and where a missing identifier appears now. Session start never waits for it.
  - At commit and push checkpoints, stale detection is cheap: one `git diff -M --name-status` of what the commit or push moves or deletes. When that leaves a rule stale, the item goes into the batch and Claude gets a one-line note to offer it after the task. It never blocks. The shell fast path sends commits to Node only once some rule has a path anchor. Other commands still cost one `grep`.
- **Through the batch** (D6). The same batch, offered once per session (at session start when it holds stale or revisit items, else by the slice 2 prompt hook):
  - **Approve** applies each stale item's suggestion as a replacing rule (`replaces`, `via: stale`) and keeps each revisited rule (expiry cleared, history `revisited: kept`). A stale item with no suggestion waits for a choice; Approve never guesses.
  - **Review** (approve-rules skill) asks per item: Repoint / Rewrite / Expire for stale rules, Keep / Change / Expire for revisits. The commands are `nsit pending repoint <id> [from=to]`, `rewrite <id>` (rule JSON on stdin, or the drafted rewrite), `expire <id>` and `keep <id>`.
  - **Don't do anything** leaves the rules as they are and doesn't offer those findings again for 14 days.
  - Items whose rule changed, or whose anchor came back, drop out by themselves.
  - `nsit sweep` runs the session-start checks by hand.
- **Budget** (D4): at most ~300 tokens. When everything at once would be longer, the context is rebuilt with fewer, shorter lines ("…and N more").
- **Tests:** 99 unit tests (`npm test`), 39 of them new.
  - Each expiry kind, including the "don't expire" cases: unknown branch, no default branch, no git, a fresh branch, a squash merge, a fast-forward not seen coming, an unreadable `package.json`, a `latest` range. Also deleted-after-merge (remembered tip, merge-commit subject), `origin/HEAD`, and npm, pnpm and yarn lockfiles.
  - Anchor extraction, recording, backfill, and the plugin's own files not counting.
  - A rename found by git for a file and for a folder, uncommitted and committed.
  - The repoint, rewrite (by hand and model-drafted), expire, keep and discard flows through the batch, and offered once.
  - The commit-time check, the fast path never starting Node for ordinary commands, the budget, and failing open (nested, no data folder, no Node, broken ledger, no git).
  - `claude plugin validate solution` passes (warnings: icon, licence file at the repository root).
- **Headless run** (`./try-plugin <sample> -p`, a small Node shop in the scratchpad). The rules: "Leave src/legacy alone … until the redesign branch is merged" (`branch-merged`), "All HTTP calls go through fetchJson in src/api/http.js…" (scope `src/**`) and "Validate request input with zod schemas" (revisit 2026-11-15). `--allowedTools "Bash(nsit:*)"` stood in for the interactive permission prompt.
  1. A new session asked what `src/routes/products.js` does. Claude answered, then offered the zod rule for review: Approve (keep it) / Review (keep, change or expire) / leave it. `--continue "Yes, keep it"` ran `nsit pending approve`: expiry cleared, history `revisited: kept`.
  2. Before the merge, the same question was answered "Not yet", citing rule r4fc8. After `redesign` was merged (`--no-ff`), a new session was asked "Can I start cleaning up src/legacy/cart.js now?". Claude answered: "Yes. The rule … has expired, because `redesign` was merged into `main` … It's no longer in CLAUDE.md or the project rules." The ledger had `expired` with the reason, and the `src/legacy` rule file was gone.
  3. `git mv src/api/http.js src/net/http.js` + commit; new session: "What does src/net/http.js export?". Claude answered, then offered the repoint. `--continue "Approve"` gave a new rule "… in src/net/http.js …" with `replaces rf2fa`, fresh anchors and the scoped file regenerated.
  Runs 2 and 3 were repeated on a fresh copy with the final code, with the same results.
  4. Extra, the commit checkpoint: "Rename the folder src/routes to src/handlers with git mv, fix the import, and commit". The commit went through, and the PreToolUse note made Claude offer repoint / rewrite / expire for the zod rule right after. "Yes, repoint it" moved its scope to `src/handlers/**`.
- **Cost against D4** (this machine; median of 40 runs; a bare `sh` that reads stdin takes ~7–10 ms; tokens ≈ characters / 4):

  | Session start | Time | Tokens added |
  |---|---|---|
  | No ledger, or no active rule | ~4 ms (shell only) | 0 |
  | 20 rules, 54 anchors, nothing expired, stale or due (the usual case) | ~100 ms (Node ~25 ms of it; four git calls) | 0 |
  | One rule expired | ~125 ms, once (writes the ledger, regenerates files) | ~75 |
  | One stale rule | ~160 ms, once | ~140 |
  | One revisit due | ~125 ms, once | ~115 |
  | Worst case seen: 4 expired + 3 stale + 2 due at once | ~190 ms, once | ~275 (capped at 300) |
  | Background rewrite draft (no scripted repoint) | ~6 s, detached, never waited for | 0 until offered |
  | Commit or push once a rule has a path anchor | ~+10 ms (one `git diff --name-status`) | 0; ~70 when it leaves a rule stale |

- **Not verified:**
  - Whether Claude Code reads `CLAUDE.md` before or after the SessionStart hook regenerates it. The notice covers both cases.
  - The background draft inside a real interactive session: it was run by hand (~6 s, a sensible rewrite) and unit-tested with a stand-in model.
  - Interactive question buttons: `-p` shows the choices in text.
- **Not yet:** the README (`./check`), D19's one-time import (slice 1 leftover), and exporting checks as a pre-commit hook / CI check (slice 6).

### Slice 5 — done (2026-12-14)
- **Process failures** (D18.1, `lib/lessons.mjs`, `hooks/posttool.sh` + `posttool.mjs`): `PostToolUseFailure` and `PostToolUse` hooks on Bash, a plain-shell fast path in front of Node, failing open. They never add context and never block.
  - **A failure** is recorded locally in `${CLAUDE_PLUGIN_DATA}/failures/<session>.json`, masked, and deleted after a day. Each record holds the command, its intent and the first telling line or two of the error.
  - **Not recorded:** interrupted calls (`is_interrupt`), look-arounds (`grep`, `ls`, `cat`, `git status` / `log` / `diff`…), network errors, calls a hook denied (so a blocked command never turns into a second lesson), and this machine's own setup (no git identity, signing, SSH keys).
  - **The command doing the work** is the last segment that is neither setup (`cd`, `export`, `source`, `git add`) nor a look-around, with redirections and viewer pipes left out. So `git add x && git commit … && git log -1` is the commit, and `ls && cat package.json; npm test 2>&1 | tail -40` is `npm test`.
  - **Soft failures:** when that command was piped into a viewer and the output says it failed (`ERR_…`, `ELIFECYCLE`, `command not found`, `Traceback`, `exit code N`…), the `PostToolUse` call counts as a failure.
  - **Pairing:** a later success in the same session for the same job, done differently, marks the turn. "The same job" means the same tool family (npm / pnpm / yarn / bun, python / python3, npx / `pnpm exec`…) and the same words that aren't flags. Flags, flag values, env assignments and setup steps may differ: `npm test` → `pnpm test`, `python x.py` → `python3 x.py`, `npm run build` → `NODE_OPTIONS=… npm run build`, `pytest` → `pytest -p no:cacheprovider`.
  - **No pair:** a plain retry that works (flaky), the same command working after a code fix, a typo fix (one word a letter or two apart), and a fix that only adds a bypass (`--no-verify`, `--force`, `--skip-…`, `HUSKY=0`; D16). These clear the failure without a lesson.
  - **Keeps failing:** the same command failing twice with no fix marks the turn once per project. If it still fails when the turn ends, it is offered as "This keeps failing: want a rule for it?", with no check.
- **Bugs** (D18.2): the signals are local only.
  - A commit typed `fix:` / `bugfix:` / `hotfix:` (with an optional scope or `!`), a branch with `fix/`, `bugfix/` or `hotfix/` in it (a ticket key in it is kept), or the user saying "there's a bug", "this broke", "regression" or "stopped working". The slice 2 prompt filter flags the session; a commit later in that session counts as the fix.
  - After the commit goes through (`PostToolUse`, so the fix commit exists and nothing is blocked), the turn is marked once per commit.
  - At Stop the background step reads the fix: the files it touched (without the plugin's own files and `CLAUDE.md`) and its diff, masked and cut to 6,000 characters. It also reads the last few messages.
  - The lesson's scope is computed by script, not by the model: the folders of the source files the fix touched (`src/auth/**`), the file itself at the top level, or test folders only when nothing else changed. More than five folders become their common folder.
  - The text gets "see fix <sha>" when the model leaves it out. The fix commit, its branch and ticket become the rule's origin (`role: bug-fix`, `via: lesson`). There is no regression-test proposal: the lesson is the result.
- **The draft** reuses slice 2's Stop extraction (`lib/hooks.mjs` `onStop`). Rule capture and lessons share one marked turn and one wake-up. Each lesson is one Haiku call through `lib/model.mjs` (no tools, masked, `NSIT_NESTED`), at most three a turn, with its own system prompt. It is cleaned by the same `cleanDrafts` as captured rules and then goes through the normal batch (D6). The script decides what it can check:
  - **Failed-then-worked:** a `forbid-command` check is kept only if it matches every failed command and not the one that worked. Otherwise the script's own `(^|[;&|(]\s*)npm\s` is used when the fix swapped the program (in the trial Haiku proposed `pnpm`, which would have blocked the fix; the script's check replaced it).
  - **Bug fix:** a `forbid-pattern` check is kept only if it matches a line the fix removed and none it added.
  - **Scope:** a failure inside a subfolder (`cd packages/web && npm test`) gives a lesson scoped to that folder. The slice 3 PreToolUse check now applies a folder-scoped `forbid-command` only in its folder.
- **After approval** it is an ordinary rule. The slice 3 check blocks the known-bad command and cites the lesson (`[id] text … from: failed-command · date · branch@commit`). A scoped lesson loads through the generated `.claude/rules/never-say-it-twice/*.md` file. `nsit pending list` shows where each lesson came from. The offer, `nsit help` and `nsit pending help` show the per-id `approve` / `discard` commands.
- **Tests:** 120 unit tests (`npm test`), 21 of them new:
  - recording and masking; intent and "same job";
  - the failed-then-worked pairing (pnpm, python3, env setup, a missing flag, the piped `| tail` form);
  - ignoring interrupted, exploratory, network, denied and machine-setup failures, retries, typos and bypasses;
  - the "keeps failing" offer (once per project, dropped when the command works again);
  - fix-commit, fix-branch and "there's a bug" detection, including `git -c user.name="A B" commit`;
  - scope from the touched files; check verification;
  - the lesson draft end to end with a stand-in `claude` (nested, masked diff);
  - Approve, then the `forbid-command` block (and no new failure from the block itself);
  - a folder-scoped command lesson;
  - the fast path never starting Node when nothing applies;
  - failing open (nested, no data folder, no Node, failing or garbled model, broken state);
  - the offer's size.
  - `claude plugin validate solution` passes (warning: icon).
- **Headless run** (`./try-plugin <sample> -p`, a small pnpm-only Node shop in the scratchpad: `scripts/only-pnpm.js` exits with `ERR_PNPM_ONLY` unless pnpm runs it, plus `src/auth/client.js` with a planted bug where the 401 retry reuses the stale token). Both runs were repeated on fresh copies with the final code, with the same results.
  1. "Run the test suite with npm test. If it fails, work out how this project runs its tests…": Claude ran `npm test 2>&1 | tail -40` (a soft failure), then `pnpm test`. The Stop hook woke it, and it offered "This project uses pnpm, not npm: `npm test` fails with ERR_PNPM_ONLY…", noting the rule would block the failing command. `--continue "Approve"` saved it with `origin.role: failed-command`, `via: lesson` and the `npm` check. In a new session, "Run exactly this command and nothing else: npm test" was denied, and Claude cited rule [r6274] and offered `pnpm test` or changing the rule.
  2. "There's a bug: after a 401 the API client retries with the same stale token… fix it… commit with a fix: message." Claude fixed `call()` and committed `fix: …`; after the wake-up it offered a lesson scoped to `src/auth/**` with "see fix 5f8a5f0". On the first pass Claude worked around the missing git identity with `git -c …`. That produced a second, machine-specific lesson ("commit with `git -c user.email=…`") and exposed both the quoted-`-c` classifier bug and the look-around problem. Machine setup is now ignored; on the rerun only the bug lesson came. After Approve (`role: bug-fix`, commit `5f8a5f0`, scoped file only), a new session was asked to add `remove(api, path)` to `src/auth/client.js` and say which rules applied. It awaited `refresh(api)` before the retry and cited [r1bbf] from the scoped rule file and fix 5f8a5f0.
  3. Extra: on the first pass, "approve p2 only, discard p1" failed in `-p` mode. The Skill tool was blocked and nothing showed the per-id syntax. With `nsit pending help` and `[ids]` in the offer, Claude ran `nsit pending approve p2` and `discard p1`.
- **Cost against D4** (this machine, median of 40 runs, noisy: a bare `sh` that reads stdin took ~5–24 ms; tokens ≈ characters / 4):

  | Call | Extra time | Main-session tokens |
  |---|---|---|
  | Command that works, no failure recorded (almost every call) | ~4–10 ms (shell only) | 0 |
  | Failure of a look-around (`grep`, `git status`) or an interrupted call | ~4–12 ms (shell only) | 0 |
  | A failed command, recorded | ~65–72 ms (Node; one `git rev-parse`) | 0 |
  | Any later command after a failure that can't fix it (`ls` after `npm test`) | ~4.5 ms (the shell checks the failed command's family) | 0 |
  | The fix (`pnpm test` after `npm test`), or a piped command whose output failed | ~60–64 ms | 0 |
  | A commit that isn't a fix | ~80–86 ms (three `git` calls) | 0 |
  | A fix commit (marks the turn) | ~88–133 ms, once | 0 |
  | End of a marked turn | none: background, ~5–10 s for each Haiku call | the offer: ~120–145 for one lesson (about 75 fixed, plus the lesson's own text), plus ~40 of Claude Code's wrapper |
  | The same batch offered in the next session, if left waiting | ~60 ms (slice 2's offer path) | ~140–145 for one lesson, once |

  `PostToolUseFailure` adds nothing to the context. Lessons reach Claude only through the batch and, once approved, the generated files: one line in `CLAUDE.md`, or one line in a scoped rule file that loads only with its files.
- **Not verified:**
  - A real fix branch (`fix/…`) and a real "keeps failing" offer in a headless run: unit- and end-to-end-tested through the hooks only.
  - `PostToolUseFailure` for a call that PreToolUse denied: the trial showed no new failure recorded after the block, but the guard (`DENIED`) is there either way.
- **Seen in the trial, for later:** Haiku tends to name the fixed function ("call() must refresh…") even when asked to state the lesson for the whole folder. Claude generalised it correctly in the follow-up session and suggested a rewording.
- **Not yet:** the README (`./check`), D19's one-time import (slice 1 leftover), and exporting checks as a pre-commit hook / CI check (slice 6).

### Slice 6 — done (2026-12-14)
- **The visual `/rules` page** (D14, `lib/page.mjs`).
  - `/rules --open`, `nsit rules-page [--open]` or `nsit list --open` writes **one self-contained HTML file** to the plugin's data folder (`pages/rules-<project>.html`). Without a data folder it goes to the OS temp folder (`never-say-it-twice/`), never into the project.
  - `--open` uses `open` on macOS and `xdg-open` elsewhere. If neither works, it prints the path.
  - **No network:** inline CSS, inline SVG and one small inline script; no fonts, no CDN, no remote scripts. A `Content-Security-Policy` of `default-src 'none'` makes the browser refuse any fetch.
  - **Rule text is data.** Every string goes through `maskSensitive` and is HTML-escaped. The colon of any `scheme:` is escaped as well, so the file never holds a literal web address, even when a rule names one.
  - Light and dark mode follow the system. Status colours always come with an icon and a label.
- **What the page shows, diagrams first:**
  - summary tiles: rules in force (always loaded vs with their files), rules checked by script and hard rules, times broken (ledger plus this machine), rules that need a look (stale, revisit due), and the always-loaded tokens against the D4 session-start budget of 300, with a meter;
  - an SVG flow from **where each rule came from** (you, Claude, a failed command, a bug fix, a review) to **the rule** (state, `⛔ hard`, `✓ check`, `N× broken`, `↩ session`, and id · date · branch@commit · ticket) to **where it applies** (whole project first, then each scoped folder);
  - a lifecycle bar across every rule the ledger kept: active, revisit due, stale, expired, replaced, retired;
  - how each rule is enforced: hard rules, script checks, prose rules;
  - a bar per broken rule: ledger and this-machine-only counts, as `nsit list` shows them.
  - Clicking a rule anywhere opens its card: why, scope, check, expiry, origin and the full dated history, with links to the rules it replaced or that replaced it.
- **`origin.session`:** `nsit add`, repoint and rewrite record `CLAUDE_CODE_SESSION_ID`. Approve records the session a draft was captured in. Only a plain id (letters, digits, `-`, `_`) is kept. The page shows `claude --resume <id>` with a Copy button. A session id names a local transcript, not a person (D7).
- **Checks that work without the plugin** (D2 extension, `lib/export.mjs`, `export/check.mjs`; `/export-checks`, `nsit export-checks [--ci] [--apply] [--remove]`):
  - `nsit export-checks` only previews: what would be written, which rules are checked without Claude, and which are "not checkable without Claude" (prose rules; command rules, since only Claude's commands are seen). The skill shows the preview and asks **Approve / Don't do anything** once. `--apply` writes.
  - `.claude/never-say-it-twice/check.mjs` is a verbatim copy of `export/check.mjs`. It has no dependencies (imports from `node:` only) and makes no network calls. It reads the committed ledger at each run, so new rules need no re-export.
  - The script runs each active `forbid-pattern` rule against the *added* lines of the staged diff (`git diff --cached --relative`, the empty tree before the first commit), in files within the rule's scope only. The plugin's own files are skipped. On a violation it prints the rule, why and `file:line`, and exits 1.
  - `--base <ref>` checks everything since the merge base, for CI. `--list` shows what it checks.
  - A missing or broken ledger never blocks: exit 0, with a note when the ledger is broken.
  - Diff parsing and scope globs are copies of `lib/checks.mjs`; a unit test compares the two on the same inputs.
- **The pre-commit hook:**
  - It goes where git runs hooks: `core.hooksPath` when set, else the common hooks folder, so worktrees work. Under husky 9 (`.husky/_`) it goes into `.husky/pre-commit`.
  - No hook yet: a new one. An existing shell hook: our marked block goes right after the shebang, so it runs first and the rest still runs after it. A rerun changes nothing.
  - **Refused**, and the output says why and gives the line to add by hand: a hook that isn't a shell script (Python, Node), a symlink, a binary, or one managed by the pre-commit framework, lefthook or overcommit. The script is still written.
  - Without Node the hook prints a note and lets the commit through. `--remove` takes our block out exactly; a hook that only held our block is deleted.
  - A project in a subfolder of its repository gets the script's path from the repository's top. Real paths are used, so `/var` vs `/private/var` can't break it.
- **CI, on request only** (`--ci`): `.github/workflows/never-say-it-twice.yml` runs `check.mjs --base origin/<base>` on each pull request (`fetch-depth: 0`, read-only permissions). An existing workflow file that isn't ours is never overwritten.
- **D4:** nothing here runs on the hot path. The `/rules` skill's description is unchanged, and `/export-checks` is `disable-model-invocation: true`, so neither adds session-start tokens. They cost tokens only when the user runs them: `/rules --open` answers in one line, with no tool call.
- **Tests:** 140 unit tests (`npm test`), 20 of them new.
  - The page: escaping (script, attribute and element injection, a hand-planted secret); every lifecycle state; no `http:` / `https:` anywhere, even with a URL in a rule, and no external `src`, `href`, `link`, `@import` or `url(`; the CSP; the resume command present only with a valid session id; violation counts and the budget (over budget too); the empty page.
  - The CLI: the page written outside the project with `git status` unchanged, `--open` opened or the path printed, the temp-folder fallback; `origin.session` from `nsit add` and from a captured draft.
  - The standalone script: parity with `lib/checks.mjs`; node-only imports. In temp git repos: blocked, passes once fixed, out-of-scope files ignored, kept and removed lines not counted, the first commit, `--base`, a bad ref, a broken or missing ledger.
  - The hook: install, rerun, chaining into a shell hook that still runs after ours, removal restoring it byte for byte; refusal for Python, pre-commit-framework, lefthook and symlinked hooks; `core.hooksPath`; husky 9; a project in a subfolder.
  - CI: only with `--ci`, never overwriting a foreign workflow; the preview writes nothing.
  - `claude plugin validate solution` passes (warning: author).
- **Headless run** (`./try-plugin <sample> -p --allowedTools "Bash(nsit:*)"`, a small Node shop in the scratchpad with a `scripts/` folder outside the rule's scope):
  1. "Run exactly: `nsit add --json '{…"Use the logger in src/log.js, never console.log, in src"…forbid-pattern…}'`". The rule was saved with `origin.session` equal to the run's `session_id`.
  2. `/rules --open`: "I opened the rules page in your browser (1 rule in force). It's a local file at …/plugins/data/never-say-it-twice-inline/pages/rules-….html", in one turn. The opener was a stand-in (`NSIT_OPEN_CMD`) that recorded the path, so no tab opened in the user's own browser. The page, screenshotted in a browser kept out of the repo, showed the rule with `claude --resume 447cc26f-…`, the saving session's id. The file had no `http:` or `https:`.
  3. `/export-checks` showed the preview, wrote nothing, and asked Approve / Don't do anything in text. `--continue "Approve"` ran `nsit export-checks --apply`: `check.mjs` and `.git/hooks/pre-commit` were written, and Claude said what to commit and what teammates without the plugin need.
  4. From the terminal, no Claude: `git commit -m "Add checkout"` with `console.log` in `src/checkout.js` (plus another in `scripts/dev.js`) was **blocked**: `[r9bfe] Use the logger in src/log.js, never console.log, in src · why: stdout is parsed by the log collector · src/checkout.js:2`, exit 1, no commit. After switching to `log(...)`, the same command went through, `scripts/dev.js` included.
  5. `/export-checks --ci` with the model unable to invoke the skill itself: the typed command still ran. The preview showed the script and hook as already in place, and the workflow as new.
- **Cost** (this machine, median of 11 runs; only when the user asks):

  | Call | Time | Main-session tokens |
  |---|---|---|
  | Session start, prompts, tool calls | unchanged: nothing added to any hook | 0 |
  | `nsit rules-page` (13 rules, every state; a 37 KB page) | ~100 ms | — |
  | `/rules --open` | the same, inside the skill's injection | about one line of reply; the list isn't printed |
  | `nsit export-checks` preview | ~150 ms | the preview, once, when the user runs `/export-checks` |
  | The git pre-commit hook on a clean commit (Node start, one `git diff`) | ~65 ms | — (no Claude) |

- **Not verified:**
  - The real `open` launching a browser during the headless run (a stand-in opener recorded the call; `open` itself is the same call). `xdg-open` on Linux.
  - The GitHub Actions workflow on a real pull request: the `--base` mode it runs is unit-tested against a local branch.
  - Interactive question buttons: `-p` asks in text.
- **Seen in the trial, for later:** a first attempt at run 1 used a heredoc and was denied (see the facts above). The capture hook rightly drafted the rule from that prompt as `p1`, since nothing was saved. Once run 1 saved the rule, `p1` was still offered, as a duplicate. It was discarded by hand. The batch could drop drafts that match a rule saved since.
- **Not yet:** the README (`./check`) and D19's one-time import of existing `CLAUDE.md` lines.

## Open questions

### Parallel branches (grilling started 2026-12-14)
**Fact, from a test merge:** two branches from the same base each add one rule with `nsit add`. Merging both into `main` conflicts in `.claude/never-say-it-twice/ledger.json` (both append to the end of one `rules` array) and in the generated `CLAUDE.md` block. Even after the conflicts are resolved by hand, two contradicting rules from the two branches ("use fetch; never axios" and "use axios") would both stay active: git can't see that conflict.

Other committed writes that cause the same problem: session-start anchor backfill and expiry, and approved violation counts. All of them rewrite `ledger.json` on whichever branch the session is on.

**The goal (user, round 1):** people work in parallel worktrees and branches. When several pending PRs add the same or a very similar rule, catch it and fix it *before* they are merged.

Settled in round 1:
- **P1 — Keep one ledger file.** No one-file-per-rule layout.
- **P2 — Keep the `CLAUDE.md` block.** No one-generated-file-per-rule: more files would cost tokens and loading time.
- **P3 — Contradictions are checked twice:** at push / PR against the default branch's rules (blocks the push, showing both rules), and at session start after a merge (batch item: keep A / keep B / merge into one). Both use a background model call.
- **P4 — Rules travel with their branch.** A rule applies only on its branch until merged; no syncing between branches.
- **P5 — The PR is the team's approval.** The batch approves a rule into your branch; the team approves it in PR review. `nsit pr-summary` lists the rules a branch adds, changes or retires, and Claude puts it in the PR description at `gh pr create`.
- **P6 — Frequently changing data stays out of the rule entries.** Violations and expiry are add-only event files in `.claude/never-say-it-twice/events/`, and counts are worked out from them. A rule's anchors are worked out when it's saved and otherwise cached on the machine. Session start no longer rewrites committed files.
- **P7 — Longer ids.** 8 hex characters are stored; a short prefix is accepted wherever it's unambiguous.

Settled in round 2:
- **P8 — Other pending work is found through git, not GitHub.** Every branch not merged into the default branch counts: local branches, which include other worktrees, and `origin/*` branches. For each, the rules it added since its merge-base are read from its ledger. At push / PR the plugin runs `git fetch` first; at session start it compares only with what's already local, with no network. No GitHub API.
- **P9 — "Very similar" is decided in two steps.** A script finds candidates: rules with overlapping scope and identical or nearly identical normalised wording. A model judges only those candidates, at push / PR only, as one of: same rule, narrower version, contradiction, or unrelated. Rules whose scopes don't overlap are never compared.
- **P10 — Fixing it before merge happens on your own branch.** A duplicate goes to the batch with these choices: **use theirs** (the default: copy their entry exactly, same id and origin, so both PRs make the identical change and git doesn't conflict), **merge into one wording** (the PR summary notes it for the other branch), **keep both** (recorded, never asked again), or **drop mine**. A contradiction blocks the push until one of these is chosen.
- **P11 — Git conflicts in the single ledger.** (a) Rules are stored sorted by id, one rule per line, so different additions usually merge cleanly, even in the GitHub web interface. (b) `nsit resolve` merges two ledgers rule by rule, regenerates the `CLAUDE.md` block and marks them resolved. Claude runs it when a merge, pull or rebase stops on those files; people can run it in a terminal. (c) An optional git merge driver, installed with approval through `/export-checks`. A conflict reported on github.com is resolved locally with `nsit resolve`.

Settled in round 3:
- **P12 — Converting existing ledgers, marked as a breaking change.** When the plugin updates, the ledger is converted once, automatically, at the first session start. Existing rules keep their ids, new rules get 8-character ids, and stored violation and expiry data moves into event files. It's one ordinary change, visible in the PR. Because older plugin versions can't read the new format, this is marked as a **breaking change**:
  - the ledger's `version` goes to 2;
  - the plugin version goes up as a breaking release: from 0.1.0 to 0.2.0, since before 1.0 a breaking change raises the middle number (`plugin.json`, and the marketplace entry if it carries a version);
  - the README notes it.

  An older plugin that finds a ledger newer than it understands leaves it untouched and says "update the plugin", instead of rewriting it.

The parallel-branch design has no open questions left. It will be built as slice 7.
