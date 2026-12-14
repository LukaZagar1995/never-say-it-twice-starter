## Their words

Yes, start slice 1

## What I did

- I built slice 1 of the plugin in `solution/`, in dependency-free Node:
  - the ledger, with who (as a role), when, why, scope, strength, expiry and git branch/commit/ticket, where replacing or forgetting a rule keeps history;
  - a redaction filter that refuses secrets and personal data without echoing them;
  - a renderer that writes whole-project rules into a marked `CLAUDE.md` block and scoped rules into `.claude/rules/never-say-it-twice/*.md` with `paths:`;
  - the `nsit` command, on the Bash PATH through the plugin's `bin/`.
- I wrote three skills: `remember` (preview, then Approve / Review / Don't do anything, and it replaces rules that contradict), `rules` and `forget`.
- I wrote 15 unit tests; all pass. Fake secrets in the tests are assembled at run time, so `./check` still passes "no secrets".
- I ran the plugin headless with `./try-plugin` on a throwaway sample project in my scratch folder:
  - the scoped `src/api` rule loaded and was followed when editing `src/api`, and stayed out when reading `src/ui`;
  - `/rules` listed it;
  - `/remember` saved a rule, then replaced it when a contradicting one came;
  - a new session recalled the latest rule.
- One run showed Claude trusting the stale `CLAUDE.md` it loaded at session start. I changed `nsit`'s output and the remember skill so the regenerated files count as current. I also stopped the dry run from showing an id that changes on save.
- I recorded the build status and the facts confirmed by running it in `docs/DESIGN.md`.

## Files changed

- `solution/.claude-plugin/plugin.json` (description)
- `solution/package.json`, `solution/bin/nsit`
- `solution/lib/cli.mjs`, `ledger.mjs`, `redact.mjs`, `render.mjs`, `git.mjs`
- `solution/skills/remember/SKILL.md`, `rules/SKILL.md`, `forget/SKILL.md`
- `solution/test/cli.test.mjs`, `ledger-render.test.mjs`, `redact.test.mjs`
- `docs/DESIGN.md`
- `.worklog/2026-12-14T131358Z-slice-1-ledger-and-skills.md` (this entry)

## Where it stands

Slice 1 is done and tested. Not done yet: the one-time import of existing `CLAUDE.md` lines, and the README (`./check` fails on it until it's replaced). Nothing is committed; waiting for them on whether to commit.
