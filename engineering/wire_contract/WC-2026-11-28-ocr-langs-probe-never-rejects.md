# WC-2026-11-28-ocr-langs-probe-never-rejects — the `--list-langs` memo never holds a rejection; its TTL is monotonic

- **Date:** 2026-11-28 (review of RCD-39, `aea989b557`).
- **Decision:** none needed — restores the documented contract of `installedTesseractModels`
  ("empty set when the binary is missing or fails") and the "within a minute" bound of
  WC-2026-11-28-ocr-langs-probe-memo; payload shape unchanged.

## Shape before (TS, the defect)

`installedTesseractModels` (`src/core/media/engine/ocr_langs.ts`) memoized the raw
`runBinary(...)` promise. A spawn that THREW (Bun.spawn ENOENT/EACCES/ETXTBSY, e.g. a binary
replaced mid package-upgrade, or a missing interpreter) left a rejected promise in the slot:
every `get_system_info` and OCR upload inside the 60 s TTL failed. The TTL was measured on
`Date.now()`: a wall-clock step back of D kept the memo alive D + 60 s.

## Shape after (TS)

A rejected spawn folds into the empty set (memoized like any failed probe: still at most one
fork per binary per minute). The default clock is `performance.now()` (monotonic), and a `now`
earlier than the probe's start is expired, never reused.

## Reason

One transient spawn error must not become a minute of errors; the freshness bound promised to
operators must hold whatever the wall clock does.

## Gate reconciliation

No frozen fixture carries this; no fixture edit. Gate: `test/unit/system_info_ocr_probe_memo.test.ts`
(rejecting scratch binary → `pdf_ocr_langs: []` for parallel builds and a later call; clock stepped
back → re-probe; default clock is not the wall clock).
