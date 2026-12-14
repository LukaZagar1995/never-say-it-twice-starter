## Their words

Q2. But isn't the issue then that anyone who is not using the plugin isn't respecting what we decided?
Q4. yes that's okay
q8. We can try first B and see how fragile its A when we have like a working solution.
q9. Yes, that would be the correct way to do it. So Claude fixes the code and violation is counted. Or we are saying that rule is wrong and first we need to fix the rule, expire it, or narrowing it down.
q10. When I say local testing, I meant if the user says, okay, go and test on the simulator, let's test it on the browser, or I will do a manual testing, or when the feature is done and the user says that he will test it, or if any point the next step would be to start like a Metro bundler or whatever user is working it to test the actual application or run the tests locally, then we will start our rule to make sure that everything is up to standards.
q11. I would agree to that
q12. Yes, that's correct.
q13. Yes, we would like to trace back who is the person who made the decision, why was it made, like some kind of, I would say ADR, but the ticket should be, some kind of ticket should be correct place to go back to, because if you have ADR, only developers can access it. If you have some kind of dedicated ticket within Jira or some kind of tool management, ticket management system where anyone can access it, then the upper management, the team leads, tech leads, whoever can easily access that kind of information.
q14. quick, yes, correct. Quick text in the flow and the visual if the user demands it.
q15. If that's correct, user on the review can adjust it if needed.

## What I did

- I added their round-2 answers to `docs/DESIGN.md` as D4 (context budget), D8 (Node first, then try plain shell), D9 (fix the code or fix the rule, no silent overrides), D10 (what counts as a local-testing checkpoint), D11 (model review only at push/PR), D12 (approval batch right after capture), D13 (decisions trace back to a ticket), D14 (`/rules` text + visual on demand) and D15 (`/remember` infers scope, lifetime, strength).
- I answered their Q2 concern: the generated `CLAUDE.md` and `.claude/rules/` files are committed and read natively by Claude Code, so teammates without the plugin still get the rules; only capture, timing and blocking need the plugin.
- I asked round 3: where the ledger lives, how tickets are linked, checkpoint detection, expiry, stale rules, learning from failures, and keeping files clean.

## Files changed

- `docs/DESIGN.md`
- `.worklog/2026-12-14T125318Z-round-2-answers-round-3.md` (this entry)

## Where it stands

Waiting for them: round 3 answers. Still in design; nothing built.
