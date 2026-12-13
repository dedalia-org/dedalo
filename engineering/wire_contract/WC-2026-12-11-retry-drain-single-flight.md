# WC-2026-12-11-retry-drain-single-flight — explicit pending-deletion retries share the drain lock and answer `busy`

- **Date:** 2026-12-11 (RC deep audit RCY-252 / RCX-204).
- **Decision:** DEC-12; ruling D2 (bounds typed, before the work). Gate:
  `test/unit/diffusion_pending_retry_door_native.test.ts` (L: limit clamp; S: real advisory lock
  held by another session → action and widget retry nothing; C: control).
- **Shape before (TS):** `dd_diffusion_api retry_pending_deletions` and the
  `diffusion_server_control` widget's `retry_pending_deletions` ran the dd1758 drain with NO
  single-flight (only the automatic run-start / media-index drains took the lock): an explicit
  retry during a run's opening drain attempted the same rows twice. The widget passed
  `options.limit` through unchecked (`LIMIT 1e+21` was an SQL error; `1e6` drained the whole queue
  in one request). Payloads: action `{summary, total, retried, remaining}`, widget
  `{total, retried, remaining}`.
- **Shape after (TS):** both doors run inside the same Postgres advisory-lock single-flight as the
  automatic drains (`jobs/pending_retry.ts` `retryPendingDeletionsExplicitly`); the limit is
  clamped at the door to an integer in [1, 1000] (non-number → 100). Both payloads gain
  `busy: boolean`. Losing the lock retries nothing and answers `busy: true`, `retried: 0`,
  `total = remaining = <current pending count>`; the action's `summary` is then
  `A pending-deletion drain is already running; nothing retried (<n> pending)`, the widget's `msg`
  the same sentence (no `OK.` prefix). A won drain answers as before plus `busy: false`.
- **Client:** none required — tool_diffusion prints the payload `summary`, the widget prints `msg`.
- **Gate reconciliation:** TS-only (no PHP oracle for the lock); no fixture touched.
