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

## Addendum 2026-12-13 — shipped in 7.0.0 (owner seal ruling)

Owner ruling 2026-12-13: "Unseal 7.0.0" — v7 is pre-stable. The section "Not yet shipped" above is
superseded:

- `install/db/migrations/0018_record_generation_epoch_bigint.sql` (boot, `incompatible`, 7.0.0):
  `dedalo_ts_record_generation.epoch_tm_id` → bigint (a TM id; `RECORD_GENERATION_TABLE_DDL` says
  bigint too).
- `install/db/migrations/0019_log_ids_bigint_online.sql` (online, `incompatible`, 7.0.0): the three
  directives.
- The seal records the ruling AS DATA: `install/db/migrations.sealed.json` `rulings[]` (triple,
  the two files, date, ruling); 7.0.0 re-sealed with nine files. The history gate admits an
  addition to a committed seal set only when a ruling names it, never a removal, and a committed
  ruling is append-only (`install/db/migration_seal.ts` `sealHistoryDrift`, `rulingProblems`;
  gate `migration_content_hash_tripwire` + its planted legs). A rollback between two 7.0.0 builds
  across this migration is not same-model: the restore door's `confirm_downgrade` is the guard.
- The seed's `schema.sql` declares the three ids `bigint`; the seed compiler meets a widening
  directive with an ASSERTION that the column is already bigint (`seed_build.ts`
  `applyOnlineMigration`), never by sending it to Postgres.
- In the same release, `0020_relation_index_referrer_online.sql` (online, `compatible`): the
  inverse readers' covering index `matrix_relation_index_referrer_idx (target_section_tipo,
  target_section_id, section_id, section_tipo)`, CONCURRENTLY (owner ruling 2026-12-13, "Yes,
  online index"); declared in `src/core/db/db_pg_definitions.json`.

Proved in the C4 lane database: an install built by the previous HEAD (int4, 17 migrations) took
0018 at boot and 0019 + 0020 online (50 000 synthetic history rows kept their ids, every index
VALID, no twin column or trigger left); a fresh install from the recompiled seed starts bigint
with the index, every directive a no-op. Duration: `engineering/PRODUCTION.md` → "Log id
widening". Still int4, by ruling: `matrix_activity.section_id` (a ledgered limit with a readout —
`WC-2026-12-13-database-info-id-headroom`).

### The NOT NULL constraint's name (found by seed ≡ migrated)

PostgreSQL 18 records a column's NOT NULL as a named constraint, named after the column it was set
on. The widening set it on the twin (`<table>_id_wide_not_null`, suffixed `1` while the stage-3
check held that name), and the rename of the column kept it: an upgraded schema differed from a
fresh install's (`<table>_id_not_null`). The swap now renames it to the canonical name
(`id_widening.ts` `canonicalNotNullName`; a no-op before PostgreSQL 18). Gate:
`seed_equals_migrated_native` — whose road A now runs every online file the runner's way (index
builds autocommit; a `dedalo_widen_id_column` directive through `widenIdColumn` itself) and widens
the previous release's integer ids for real; red before the fix. No installation ran the earlier
shape (0019 ships in this release).

## Addendum 2026-12-16 — the swap under a live pool; the keyset cursors (RCZ-017, RCZ-096, RCZ-113)

No wire change. Engine-side completions of the class "a reader of a widened log id":

- **Prepared statements across the swap (RCZ-017).** Bun prepares pooled statements per
  connection; after the swap a statement that returned the int4 id answers `0A000 cached plan
  must not change result type` inside a transaction (measured, Bun 1.4.5 / PG 18; outside a
  transaction Bun re-prepares silently). `src/core/db/postgres.ts` now holds each lane's pool as a
  GENERATION: `recyclePoolConnections` swaps in a fresh pool and closes the old one when its last
  running span (statement, transaction, reservation) ends. The widening swap recycles its own
  process at once; any process meets its first `0A000` on a current generation and recycles
  itself (one failed transaction there, never one per stale statement). Gate:
  `id_widening_native` W6 (no failure after the swap) / W7 (another process's change heals after
  one) — mutants red.
- **Keyset cursors (RCZ-096).** The three walks that carry a log id between pages bind it
  `::bigint` (was `::int`, 22003 past 2^31): the matrix_activity retention prune, the dd1758
  settled-ledger prune, the user-activity aggregation. The dd1758 test seam's scratch twin is
  bigint like the real table. Gate: `log_id_keyset_bigint_native` (planted ids past 2^31, one row
  per page; each `::int` mutant red).
- **Locks (RCZ-113).** Three brief ACCESS EXCLUSIVE acquisitions per table (stage 1, stage 3's
  `NOT VALID` check, the swap), each under the 5 s wait and retried; the docs said one.
  `engineering/PRODUCTION.md` → "Log id widening", the `id_widening.ts` and `migrate.ts` headers.
