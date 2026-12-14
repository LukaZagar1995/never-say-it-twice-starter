## Their words

q12 yes, if we update the plugin we should also update the ledgers with, but we should mark it as braking change potentially

## What I did

- I recorded P12 in `docs/DESIGN.md`:
  - existing ledgers are converted once, automatically, keeping their ids;
  - the change is marked as breaking: ledger `version` 2, the plugin version raised from 0.1.0 to 0.2.0 (the breaking-change bump before 1.0), and a README note;
  - an older plugin that meets a newer ledger leaves it untouched and asks to be updated.
- I checked the current version: `plugin.json` says 0.1.0, and the marketplace entry has no version.
- The parallel-branch design now has no open questions. I asked them to confirm before slice 7 is built.

## Files changed

- `docs/DESIGN.md`
- `.worklog/2026-12-14T165038Z-migration-breaking-change.md` (this entry; not committed)

## Where it stands

Waiting for them: confirmation to build slice 7 (parallel branches) in a new session.
