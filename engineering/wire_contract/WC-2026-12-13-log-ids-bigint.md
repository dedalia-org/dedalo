# WC-2026-12-13-log-ids-bigint — append-only log ids become bigint, online; TM ids stay numbers on the wire

- **Date:** 2026-12-13 (RC deep audit, Phase C lane C4 — E9; owner ruling 2026-12-11: a boot
  migration with an ONLINE rewrite plan and a documented duration).
- **Decision:** DEC-12 (gated: `test/unit/id_widening_native.test.ts` W1–W5).
- Code: `install/db/id_widening.ts` (the procedure), `install/db/online_migration.ts` (the
  `widen_id` directive, closed to `WIDEN_ID_TARGETS`), `install/db/migrate.ts` (runs it, stoppable
  between backfill batches); readers: `src/core/db/time_machine.ts` `rowFromDb`,
  `src/core/resolve/read_tm.ts` `tmRowOf`.

## Shape before

`matrix_time_machine.id`, `matrix_activity.id`, `matrix_activity_diffusion.id` are `integer` on
sequences with NO MAXVALUE: past 2^31-1 every INSERT fails 22003 — every audited save refused. The
only remedy in the tree was `ALTER COLUMN TYPE bigint`: a rewrite of the table and every index under
ACCESS EXCLUSIVE.

## Shape after

- The online class gains ONE directive, `SELECT dedalo_widen_id_column('<table>', '<column>')`
  (never sent to Postgres), closed to the three append-only log ids. It runs post-listen: twin
  column + BEFORE INSERT trigger, a batched resumable backfill (20 000 rows per transaction), a
  `NOT VALID` NOT NULL check then VALIDATE, a CONCURRENT twin of every index naming the id, then one
  short catalogue swap under a 5 s lock wait (retried). Idempotent from any interruption; a wide
  column answers at once. The column moves last on a migrated table (no reader may rely on log
  column order).
- The driver returns int8 as a string. The TM readers normalize the id to a NUMBER at their two
  roots (`rowFromDb`, `tmRowOf`), so every comparison (`lane_state`, `frame_as_of`, the tool's
  frame check) stays numeric and the wire keeps numbers: dd15 `entries[].section_id` /
  `matrix_id`, cell `section_id` / `parent_section_id` / `row_section_id`, rsc329 `matrix_id`,
  error coordinate `tm_id`. Every TM id fits 2^53. SQL casts of a TM id to `int[]` widened to
  `bigint[]` (test corpus, `scripts/repair_tm_timestamps.ts`).

## Not yet shipped (owner ruling pending)

The migration file carrying the three directives, `dedalo_ts_record_generation.epoch_tm_id` →
bigint, and the seed's `id bigint` are class `incompatible` (a previous build reads the id as a
number); triple 7.0.0 is SEALED, so they need the release that may hold them. Until then nothing
widens; the readers and the procedure are inert on int4.

## Gate reconciliation

No wire change: TM ids were numbers and stay numbers. No parity fixture is touched.
