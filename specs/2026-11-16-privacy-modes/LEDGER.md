# LEDGER (transient, deleted at cleanup)

## Notes

- Branch state at plan time: `spec/privacy-modes` at `765c1c0`
  (status Reviewed, owner approved 2026-12-18); merged `origin/main` at
  `a742b76` (10.0.0, deps #144–#151) with `--no-ff` in this PR's merge
  commit; engine survey re-run at 9.23.1 (R17), recorded in spec.md.
- Two CodeRabbit threads on this PR are fixed in `765c1c0` but not yet
  marked resolved in the UI (auto-mode permission); the user resolves or
  approves before merge.
- Version stays 10.0.1 (PATCH, spec only) until the implementation
  lands; it becomes the next MINOR then.

## Task status

| # | Task | Status |
|---|---|---|
| 1 | Mode module (`privacyMode.ts` + tests) | pending |
| 2 | Gate call sites (updateCheck, tipJar) | pending |
| 3 | Controller getter gate + R10b foreground session | pending |
| 4 | `alsoKeepModelIds` on the orphan sweep | pending |
| 5 | Hub machine rows M6–M15 + strict guard | pending |
| 6 | Confirm sheet `selectable`/`keepOpen`, no remount | pending |
| 7 | NoteMarkdown shared `onLinkPress` + typecheck file | pending |
| 8 | Switch flow core + strict sweep + flow suite | pending |
| 9 | Sheet host + phase copy | pending |
| 10 | Hub hold, layout wait, R10i confirmations | pending |
| 11 | Screens and copy (Settings, notices, control, R5) | pending |
| 12 | Proof suites (strictPrivacyJournal, coverage) | pending |
| 13 | Seeding retrofit of legacy suites | pending |
| 14 | Policy, VERSIONING, bump, Implemented, cleanup | pending |

## Decisions / deviations

(filled as implementation proceeds; every deviation from spec.md goes
here with its reason)
