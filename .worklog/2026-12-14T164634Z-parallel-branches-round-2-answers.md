## Their words

q8 yes, q9 yes, q10 yes, q11 yes

## What I did

- I recorded their round-2 answers in the "Parallel branches" section of `docs/DESIGN.md` as P8–P11:
  - pending work is found through git branches and worktrees, with a fetch only at push/PR and no GitHub API;
  - candidates are found by script and judged by a model at push/PR only;
  - fixing before merge happens on your own branch, with "use theirs" as the default for duplicates and contradictions blocking the push;
  - the ledger is sorted with one rule per line, plus `nsit resolve` and an optional merge driver.
- I asked the last open question (migrating existing ledgers) and asked them to confirm the design before building it.

## Files changed

- `docs/DESIGN.md`
- `.worklog/2026-12-14T164634Z-parallel-branches-round-2-answers.md` (this entry; not committed)

## Where it stands

Waiting for them: the answer on migration, and confirmation that the parallel-branch design is right before it's built.
