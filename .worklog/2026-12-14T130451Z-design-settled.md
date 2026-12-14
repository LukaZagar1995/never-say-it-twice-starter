## Their words

q16b I wouldn't agree to this because this leaves user options where he can skip or bypass the rules without any meaning, or usually developers are trying to find the workarounds and not do the code in the way that they should. So session only, I don't see benefit with this. Like if I'm debugging this, then we should have better debugging tools rather than change the rules itself.
q18b. Bugs would become lessons on itself.
q20. yes order looks good
q21. Yes, also I have some pet project where we can test it on down the line

## What I did

- I recorded their final answers in `docs/DESIGN.md`: D16 now has no "session only" or "branch only" rules, and temporary remarks are never captured and never weaken a rule. D18 turns bug fixes into scoped lessons. D20 is the build order in six slices. D21 is the test plan, including a later run on their own pet project.
- I read "Bugs would become lessons on itself" as: a bug becomes a lesson, with no automatic regression-test proposal. I said so in my reply so they can correct it.
- The design has no open questions left. I summarised it and asked them to confirm before I start building slice 1.

## Files changed

- `docs/DESIGN.md`
- `.worklog/2026-12-14T130451Z-design-settled.md` (this entry)

## Where it stands

Waiting for them: confirmation that the design is right, then slice 1 (ledger, generated files, `/remember`, `/rules`, `/forget`).
