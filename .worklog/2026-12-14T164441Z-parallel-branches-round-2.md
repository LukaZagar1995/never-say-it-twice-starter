## Their words

q1 I don't think one ledger or one file per rule makes sense. I just want to resolve issues when if the multiple users, like nowadays users are working on multiple work trees and stuff like this. So I want to cover the case when there is like a couple pending PRs that needs to be merged at once and they add like the same rule or very similar rule. So I want to catch those and fix those before they get merged.
q2 I don't think this is a good solution because it decreases the costs, loading time, and stuff like this. So I wouldn't agree with this.
q3 be the case. I agree to this.
q4. Yes. Yes, rule travels with the branch.
q5 - Yes, correct.
q6- yes
q7 - yes

## What I did

- I recorded their round-1 answers in the "Parallel branches" section of `docs/DESIGN.md` as P1–P7:
  - keep one ledger file and the `CLAUDE.md` block;
  - check for contradictions at push/PR and after a merge;
  - rules travel with their branch;
  - the PR is the team's approval, with an `nsit pr-summary`;
  - frequently changing data goes in add-only event files or a local cache;
  - 8-character ids.
- I wrote down their goal: catch the same or very similar rule in several pending PRs and fix it before they're merged.
- I asked round 2: where to look for other pending branches, how "very similar" is judged, what fixing it before merge does, and how git conflicts in the single ledger file get resolved.

## Files changed

- `docs/DESIGN.md`
- `.worklog/2026-12-14T164441Z-parallel-branches-round-2.md` (this entry; not committed)

## Where it stands

Waiting for them: round 2 answers.
