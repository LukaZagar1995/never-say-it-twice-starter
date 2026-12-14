## Their words

So I'm joined on one hackathon session, and we are trying to create a plugin for Claude Code to resolve one specific issue, and that is never say twice, meaning that sometimes in the sessions or during our development, we are trying to put some rules, but they can be splitted against different sessions, or in one session we forgot to say add this to the rules or something like this. So idea of this project is, as we are developing the project or the code base or whatever, that we should never repeat ourselves, and that the rules and ideas and code principles that we are doing during the sessions will be stored somewhere, and that we can easily access them and that we can also easily verify against them. So as the code base is getting larger, as we are running more parallel sessions or more tasks or something similar, we don't want to pollute our code base. This usually happens if we have like long running sessions, and sometimes we just forget to switch, or when we are starting a new session and it doesn't have like a context of previous sessions or something like this. So we want to try to remedy this. We have like some kind of starter pack and some brief explanation of the problem, but I would like to enhance on this and try to first discuss or how the potential solution would look like and what would entail. Some of the core principles that I would also like, it's the performance. We need to be careful if we are introducing these kinds of rules, how the performance of the ongoing session would look like, as well as what would happen with the token usage. Will it increase or will it decrease? We can go and start the session with Matchbox, Skill, and Grill Me with Docs, where we would just talk about the issue and try to talk about the solution.

## What I did

- I read the starter kit: README (the six scored jobs, the no-secrets rule, try-plugin, check) and the empty `solution/` manifest.
- I loaded Matt Pocock's grilling skill and asked the first round of design questions (scope, where rules live, how they're captured, token budget, enforcement, approval, secrets), each with my recommended answer, plus a first take on the token question.
- I started a helper agent in the background to check the Claude Code docs on hooks, path-scoped rules, async hooks and runtimes. It had not reported back when I wrote this.
- No design doc yet: I'll start `docs/DESIGN.md` once the first decisions are answered.

## Files changed

- `.worklog/2026-12-14T122107Z-design-grilling-round-1.md` (this entry)

## Where it stands

Waiting for them: round 1 answers. Docs check still running.
