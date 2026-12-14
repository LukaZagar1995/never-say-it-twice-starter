## Their words

I merged lastest slice PR 6
I commit latest work logs on main
I want to discuss following, maybe to use /mattpocock-skills:grill-with-docs
How to handle multiple rules added at the same time eg multiple people working on different branches, how do we want to handle this

## What I did

- I pulled `main`; it has the merge of PR #6 (slice 6). The ten work log entries from slices 2–6 are still untracked in this checkout, and `origin/main` has no new work log commit, so their commit isn't here (maybe in another clone, or not pushed). I told them.
- There is no `grill-with-docs` skill installed, so I used Matt Pocock's grilling skill, as in the first design session, and recorded the question in `docs/DESIGN.md`.
- I checked the facts myself. I simulated two branches each adding a rule from the same base, then merged both into `main` in a scratch repo. Git conflicted in `ledger.json` and `CLAUDE.md`. I also found that session-start anchor backfill, expiry and approved violation counts all rewrite the committed ledger on whatever branch the session is on.
- I asked round 1: one file per rule, generated files one per rule, contradiction checks at PR time and after a merge, rules travelling with their branch, the PR as the team gate, volatile data out of the committed rule files, and longer ids.

## Files changed

- `docs/DESIGN.md` (new "Parallel branches" open question with the test-merge facts)
- `.worklog/2026-12-14T163711Z-grill-parallel-branches.md` (this entry; not committed)

## Where it stands

Waiting for them: round 1 answers on handling parallel branches.
