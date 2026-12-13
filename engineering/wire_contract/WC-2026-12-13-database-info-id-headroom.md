# WC-2026-12-13-database-info-id-headroom — database_info carries the integer id headroom

- **Date:** 2026-12-13 (RC deep audit delta, Phase C lane C4 — E9; owner ruling 2026-12-13:
  `matrix_activity.section_id` stays int4, "leave int4, ledger it", with a signal).
- **Decision:** DEC-12 (gated: `test/unit/id_headroom_native.test.ts` H1–H3).
- Code: `src/core/db/id_headroom.ts` (`readIdHeadroomRows`, `summarizeIdHeadroom`,
  `warnLowIdHeadroom`); `src/core/area_maintenance/widgets/database_info.ts` (get_value +
  eagerValue); `src/server.ts` (the boot line);
  `client/dedalo/core/area_maintenance/widgets/database_info/js/render_database_info.js`.

## Shape before

Nothing said how close a sequence-fed `integer` column stood to 2^31-1. At the ceiling every INSERT
into the table fails (22003); for `matrix_activity` the writer swallows its failures (an audit
write never fails the user action), so the activity log would stop silently.

## Shape after

- `database_info` `get_value` `data` gains `id_headroom`: `{status: 'ok'|'low'|'unknown', columns,
  low: string[], unreadable: string[], detail}` or `null` when the catalog is unreadable. The class
  is read from the catalog: every `integer` / `smallint` public column fed by a sequence — its
  default draws from one, or it is an IDENTITY column — with the sequence's last value; LOW at 80%
  of the type's ceiling, fullest first. A sequence this role may not read (no USAGE/SELECT) is
  `unknown`, never `ok`; `low` wins over `unknown`.
- The widget's eager value (WC-074) goes from `{statistics}` to `{statistics, id_headroom}`, each
  key fail-soft on its own (`null`), so a folded card warns; the eager value itself is no longer
  `null` when one readout fails.
- The client tints the card header (`warning`) when either verdict warns — ONE decision over
  statistics and headroom, so a re-render never keeps a stale tint — and shows the note + the low
  and unreadable columns (`textContent`).
- Boot: one `[boot] ID HEADROOM LOW: …` (or `UNKNOWN: …`) warning per column, never fatal.

## Gate reconciliation

`widgets_differential` excludes `value` from its byte-compare (WC-074), and `get_value` is
engine-native since WC-073: no fixture moves. Additive key; a client that ignores it is unchanged.
