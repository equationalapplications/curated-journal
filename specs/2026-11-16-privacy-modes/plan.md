# Plan: privacy modes Step 2 (transient, deleted at cleanup)

Spec: `spec.md` in this folder (binding). Each task: test first, then code.
JS/TS only — no native module, no `app.json` plugin, no permission
(Version cost). Version becomes the next MINOR when the implementation
lands: the next free MINOR **above `origin/main`** — verified
2026-12-18 that `origin/main` @ `a742b76` carries 10.0.0 in
`package.json` and `app.json` (its seven dep PRs bumped no versions),
so the branch's 10.0.1 is ahead, not behind — i.e. `10.1.0` unless
`main` has taken a MINOR by then. The bump touches `app.json`,
`package.json` root, `package-lock.json` root, and the PR title/body
together; re-check `origin/main` when un-drafting. Until the
implementation lands the PR carries 10.0.1.

**Names the spec left to the plan (fixed here; the spec may not be
contradicted):**

- Storage key: `PRIVACY_MODE_STORAGE_KEY` in `src/lib/constants.ts`;
  store is `src/lib/secureStore` (`localStorage` on web).
- Status accessor: `getPrivacyModeStatus(): 'loading' | 'saved' |
  'unsaved' | 'read-failed'` in `src/lib/privacyMode.ts` (which already
  holds `getPrivacyMode`, `canUseStorePurchases`, `canOpenSupportLink`).
- Load: `loadPrivacyMode()` — memoized for the process; returns the
  loaded mode; second call never re-reads the store.
- Set: `setPrivacyMode(mode, order)` with
  `order: 'apply-then-save' | 'save-then-apply'` (R8 steps 2–3, R9),
  serialized one call at a time; `retryPrivacyModeSave()` — re-runs the
  pending save with no apply. Save-only is correct for R8 step 3's Try
  again and R7's re-save tap on a selected Strict privacy choice (the
  mode is already applied there and steps 4–6 already ran). **R9's Try
  again is different**: a successful retry save is followed by the
  apply and the `releaseStrictStop()` backstop, per "When a save
  fails" — the switch flow's R9 retry handler does that; the helper
  itself never applies. Status transitions per R4; subscribers fire on
  mode and status changes.
- New gates in `privacyMode.ts`: `canDownloadModels()` (paths 1–2),
  `canCheckForUpdates()` (path 3).
- Controller gate adapter: `strictDownloadGate` exported from
  `privacyMode.ts`, shaped `(modelId, op) => { allowed: true } |
  { allowed: false, reason }`; ignores both arguments; fixed reason
  string `'strict_privacy'`. The singleton getter
  (`getModelDownloadController()`, `modelDownloadController.ts:936`)
  passes it as the `gate` option (controller already takes it, line
  139). No other edit to the controller.
- Strict guard on `ModelHubApi`: `strictGuard?: () => boolean` — true
  when downloads are blocked. `createModelHubApi` always supplies it,
  answering from `canDownloadModels()`; a hub API built without one
  reads as not strict. Drives M8/M14/M15; the machine never imports
  `privacyMode.ts`.
- M7's check state: `checkingPaused` (excluded from `download.tsx`'s
  `downloadPhase` list, like `checkingExisting`; R7 hides the control
  in it).
- Switch flow: `src/lib/privacySwitch.ts` — the one module that calls
  `snapshot()`, `stopForStrict()`, `abandon()`, `park()`, `load()`,
  `releaseStrictStop()` (R4; `privacyMode.ts` never imports the
  controller). Exports `startTurnOnStrict()`, `startStepOutStrict()`,
  `isSwitchRunning()`, `subscribeSwitchPhase()`; single-flight (R8,
  "One switch at a time"); owns the 10 s bounds (`withTimeout`) and the
  strict sweep (S1–S4, spare predicate (a)–(d)).
- Switch sheet: `src/components/privacy/PrivacySwitchSheet.tsx`,
  rendered once in `src/app/_layout.tsx` **outside the `isReady`
  subtree**. Content phases: confirmation → waiting → (R10g warning) →
  waiting → save-failure message; waiting states undismissable, no
  buttons; content replaced in place (the sheet must not remount on a
  content change).
- Hub hold: `useModelHub` gates `send` on `isSwitchRunning()`; the
  Import row's `router.push`, the list's "← Settings" `goBack()`, and
  the low-memory card's Continue each check the hold themselves; every
  check is re-asked after an await. The hub layout awaits the switch's
  end at the point where it already awaits `smokeTestSettled()` (no
  extra await when none runs).
- R10i kept-download settlement: one helper in the hub list module —
  `snapshot()` first (a held live/paused transfer or held pause-failed
  record settles it), else `readDownloadRow()`; both handlers re-ask
  the hold when the answer arrives.
- Share double-tap guard (owner pin): NoteMarkdown's Share… handler
  ignores presses while a `Share.share` call is in flight (module-level
  flag, cleared on settle).
- R10b: `sessionType: 'foreground'` (verified 2026-12-18: the
  `DownloadTask` options type in expo-file-system 58.0.13 is
  `NetworkTaskSessionType = 'background' | 'foreground'` — a plain
  string union, default `'background'`; no enum to import) at
  `modelDownloadService.ts` lines 26 and 71.
- Seeding helper: `__tests__/helpers/privacySeed.ts` —
  `seedPrivacyMode(mode)` loads through a mocked store pre-filled with
  the value; each suite calls it itself; `jest.setup.ts` never loads
  the mode.

**Owner verification pins (carry into tasks):**

- P1 sessionType runtime value — done, recorded above (string union, not
  enum). The R10b test asserts `'foreground'` reaches both constructions.
- P2 `deleteOrphanedCuratedModelFiles` spares the installed file by
  **path equality with `getModelPath()`** as well as `keepModelId` /
  `alsoKeepModelIds`; `modelFiles.test.ts` covers each field
  independently (path mismatch with installed id, kept by path; kept by
  id; kept by `alsoKeepModelIds`; others deleted).
- P3 the R9 recovery unit test now in spec.md's R4 bullet
  (read-failed → Standard → first save fails → Try again succeeds →
  `'default'` stored and applied, status `saved`,
  `releaseStrictStop()` called) lives in `privacyMode.test.ts` /
  the switch-flow suite.

## Tasks

1. **Mode module** (`src/lib/privacyMode.ts`, `src/lib/constants.ts`;
   `__tests__/privacyMode.test.ts`): storage, load + memoization, set
   orders, retry, status accessor, subscribe, the four gates,
   `strictDownloadGate` (refuses before load and in strict, allows in
   Standard). Every R4 bullet gets its test.
2. **Gate call sites**: `updateCheck.ts` asks `canCheckForUpdates()`
   before the check and again before the fetch (step 5 stop);
   `tipJarStore.ts` at the **six** R4 points — start of `openTipJar`,
   before `requestPurchase`, after `initConnection` before
   `fetchProducts`, before `recoverUnfinished` (both call sites), in
   `recoverUnfinished` before `getAvailablePurchases`, and in
   `handlePurchase` before `finishTransaction` — plus the close the
   flow calls at R8 step 4. Tests: `updateCheck.test.ts`,
   `updateCheckRow.test.tsx`, `tipJarStore.test.ts`,
   `tipJarSection.test.tsx` (session closes when strict turns on; stops
   after `initConnection`; `getAvailablePurchases`/`finishTransaction`
   never called in strict; copy names Settings → Privacy).
3. **Controller getter + R10b**: getter passes `strictDownloadGate`;
   both `DownloadTask` constructions pass `sessionType:
   'foreground'`. New singleton suite (the only one that calls the real
   getter): refused before load and in strict with no task; Standard
   creates one. This task owns the P1 pin (the R10b test asserts
   `'foreground'` reaches both constructions).
4. **`alsoKeepModelIds`** (`src/services/modelFiles.ts`):
   `alsoKeepModelIds?: readonly CuratedModelId[]`; `modelFiles.test.ts`
   cases per P2. The hub's caller is unchanged.
5. **Hub machine rows** (`src/machines/modelHubMachine.ts`,
   `useModelHub.tsx`): code for M6, M7 (`checkingPaused`), M8, M10,
   M11, M13, M14, M15; **plus the tests of M1 and M4a** (their code is
   #133's; Step 2 adds the caller/gate and the test each row's Test
   cell pins: M1 — Turn on from the hub on a held `paused` record
   reports `kept`, reason becomes `strict`, no `pauseAsync`, no
   `DownloadTask`; the synthetic `background` seed's later
   `APP_FOREGROUND` stays `paused` and creates no task, which is also
   the R10d test; M4a — with the exported gate adapter on
   `makeHubApi({ gate })` and the mode strict, refused start and resume
   end `paused` reason `strict` with no task and no `downloading` row
   write; after stepping out `APP_FOREGROUND` starts nothing and Resume
   goes through the network check); `strictGuard` on `ModelHubApi` +
   `createModelHubApi` supplies it. Machine tests per each row's Test
   cell (M7 replaces the one Baseline-named test; every strict pause
   asserts `pausedReason: 'strict'`). `useModelHub.test.ts`: the guard
   says strict before load and in strict, not strict in Standard.
6. **Confirm sheet** (`src/components/ui/confirm-sheet.tsx`):
   `selectable` on `Options`, `keepOpen` on `ConfirmButton`, and content
   changes keep the sheet mounted. Structural tests by testID.
7. **Note links** (`src/components/NoteMarkdown.tsx`): shared
   `onLinkPress` set after the props spread (`Props` omits it);
   `NoteMarkdown.typecheck.tsx` (lint-clean, never imported); dialog
   copy/variants per R6 (empty href, web without `navigator.share`);
   Share… = exactly `Share.share({ message: href })`, rejection ignored,
   in-flight double-tap guard; never returns `true`; never calls
   `Linking.openURL`. Markdown tests: every scheme in both modes, the
   positive control through the bare library, keep-open assertions.
8. **Switch flow core** (`src/lib/privacySwitch.ts`; new suite
   `__tests__/privacySwitchFlow.test.ts`, real controller over #133's
   fake native task): R8's try/finally order with every step-1 result
   branch (`nothing-running`, `kept`, `completed`, `not-keepable` ×
   snapshot-live or not), R10g warning → Cancel `park()` /
   Turn on and remove `abandon()`, steps 2–6, the strict sweep (S1–S4,
   spare predicate (a)–(d), read order, bounds, deletes-nothing on any
   failed read), R9 (save-then-apply, backstop `releaseStrictStop()`),
   save-failure messages with Try again/OK, the throw rules, the latch
   released on every exit (one test per exit per the Verification list),
   the sweep's one-run-and-where rules.
9. **Sheet host + copy** (`PrivacySwitchSheet.tsx`, `src/app/_layout.tsx`):
   phase rendering, waiting-state copy ("Stopping the model download…"
   / "Turning on strict privacy…", the 5 s line), undismissable
   structural tests; the sheet renders during every held call
   (Verification "While a switch runs", sheet bullets).
10. **Hub hold + layout wait + R10i** (`useModelHub.tsx`,
    `src/app/model-hub/_layout.tsx`, `index.tsx`, `download.tsx`):
    send gate, the three hold sites, layout wait at the
    `smokeTestSettled()` point, the snapshot-first confirmations (Import
    row and different-model pick, with R12's refusal first in strict and
    the re-ask ladder). Tests: no hub loads under a switch (real layout
    + spinner + no `load()` until the switch ends), mounted hub held
    (positive control after Cancel), the R10i rejection matrix
    (read rejects with nothing held → tap goes on; held + read rejects →
    confirmation from snapshot).
11. **Screens and copy**: Settings → Privacy section first in
    `(tabs)/settings.tsx` (two choices, current selected, no first-run
    prompt, not-saved line, R3 read-failure copy); hub notices (R11/R12
    bodies, Step out button, Save strict privacy button in
    `unsaved`/`read-failed` only); hub Turn on strict privacy control
    (at-rest states only, hidden while restore pending and in strict);
    `download.tsx` labels (R10e, from the mode alone) + "will start
    over" line (M13's `pauseState`) + Step out + Choose another model
    exits (M6/M11, focus-effect tests against the real machine and
    `index.tsx`); R5 alerts tap by tap with the iOS sentence
    (`Platform.OS` mocked) and Step out buttons in hub alerts.
12. **Proof suites**: `strictPrivacyJournal.test.tsx` (spy table per
    Verification, positive controls in Standard, the `__DEV__`/
    `isEnabled` update-check mocks, the full strict run over the mock
    LLM + node SQLite adapter); `privacyGateCoverage.test.ts` with the
    four allowlists exactly as the spec lists them; bootstrap-to-ready
    in strict; R3 ordering with the load held pending;
    `appConfig.test.ts` untouched.
13. **Seeding retrofit**: the three layout suites and seven screen
    suites from Verification "Seeding" call `seedPrivacyMode('default')`
    (`modelHubRamWarning.test.tsx` also gains the `readDownloadRow`
    resolves-null mock); keep-green lists pass unchanged.
14. **Policy, VERSIONING, finish**: `docs/privacy/index.html` per R15;
    the VERSIONING.md artifact check (`plutil` IPA Info.plist — no
    `NSBonjourServices`/`NSLocalNetworkUsageDescription`) next to the
    `EXUpdatesCheckOnLaunch` check; version bump to the next free MINOR
    above `origin/main` (header note; `app.json`, `package.json` and
    `package-lock.json` roots, plus the PR title/body); typecheck
    + lint + full jest green; spec status `Implemented` with on-device
    checks unchecked; cleanup commit deletes this file and `LEDGER.md`.
    `gh pr ready` and merge wait for the owner's word.

## Review focus

- An unseeded legacy suite silently runs in strict and passes for the
  wrong reason — task 13's retrofit must make each listed suite fail
  first, then pass seeded.
- The sheet remounting on a content change mid-switch (known
  `useConfirmSheet` behavior) — task 6 + task 9 structural tests.
- The sweep deleting a kept or installed file (spare-predicate order,
  path-equality rule (d), the S2–S4 commit race) — task 8's per-case
  tests + P2 in task 4.
- A refusal that exists only at the screen and not in the machine (M14/
  M15 backstops) — task 5's straight-to-actor tests.
- Copy drift from the spec's exact strings (R5 table, R8/R9
  confirmations, R3/R7 sentences) — task 11 asserts the exact strings.
