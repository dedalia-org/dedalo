# WC-2026-12-23-save-observer-items-as-read — a save returns a calculated field only as the user's read would serve it

- **Date:** 2026-12-23 (RC deep audit, Phase C2: RDA-024).
- Code: `src/core/api/handlers/dd_core_api/save.ts` (`servedObserverItems`).

## Shape before (previous TS)

A save that recomputes a `component_info` of the same record appended that observer's item to
`data.data`. The entries were the Time Machine snapshot (default data language, superuser tool set)
and nobody asked the user's level on the field: a user holding 0 on a calculated total received it by
saving one of its inputs.

## Shape after (TS)

Each observer item passes the read's grant (`ddoIsAuthorized` on its section and tipo) and its entries
are computed for the saving user, in their data language. An item they may not read, or one that cannot
be computed, is absent; the save itself is unaffected. Item keys are unchanged, and so is the Time
Machine row.

## Reason

One field has one visibility, whichever answer carries it.

## Gate reconciliation

`test/unit/info_observer_native.test.ts` (RDA-024): the same save at level 1 carries the item, at level
0 does not. Grant check removed → red.
