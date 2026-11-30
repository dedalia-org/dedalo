# WC-2026-11-30-dd1758-superseded-owes-nothing — a superseded unpublish row is not debt in any reader

- **Date:** 2026-11-30 (deep RC audit 2026-11-29, W7 review of 2b81fe9749..5187eb29d3: #4, #10, #14, #15, #19; ruling D7 / RCX-055).
- **Decision:** a dd1758 `unpublish_pending` row stamped `misc.dd1758_retry.superseded` (its
  record was restored or re-flagged and publishes again) owes nothing. Every debt reader asks ONE
  predicate, `src/core/diffusion_bridge/diffusion_delete.ts owedUnpublishClause`
  (unpublish_pending AND NOT superseded; terminal rows still owe).
- **Shape before → after:**
  - **Inspector publication state** (`record_info` → `readPublicationHistory`): a record whose
    latest dd1758 row was a superseded pending row read `state: 'pending'` until its next
    publication. → The superseded row is not the record's latest word: the state is the latest
    other row (`'published'`, `'unpublished'`, or `null` when none).
  - **Maintenance → diffusion_server_control pending count**: counted every `unpublish_pending`
    row, superseded ones included, in `matrix_activity_diffusion` by name. → counts OWED rows
    (terminal included) on the ledger's own table (`countOwedUnpublishes`).
  - **Unchanged numbers, now from the same predicate:** the retry badge (`countPendingDiffusion`,
    owed and non-terminal), the public-tier reconcile's `pending_debt` / `terminal_debt`, and the
    retention prune (an aged superseded row is history and may be pruned; an owed row never is).
- **Compatibility:** none carried; the inspector stops showing "unpublish pending" for a live
  record the queue will never retry.
- **Gate:** `test/unit/diffusion_owed_unpublish_readers_native.test.ts` (one leg per reader: retry
  badge, widget, public-tier debt, inspector state, prune). Mutants red: predicate without the
  superseded half, history probe without it, debt count bypassing it, prune keyed on any stamp,
  queue without the terminal filter, widget with it.
