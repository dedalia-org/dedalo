-- 0019 — the append-only logs' row ids become bigint, ONLINE (RC deep audit E9,
-- owner ruling 2026-12-11; WC-2026-12-13-log-ids-bigint).
--
-- WHY. matrix_time_machine.id, matrix_activity.id and matrix_activity_diffusion.id
-- are `integer` fed by sequences with NO MAXVALUE: past 2^31-1 every INSERT fails
-- (22003) — for the time machine that is every audited save, refused. A plain
-- ALTER COLUMN TYPE rewrites the table and every index under ACCESS EXCLUSIVE
-- (tens of minutes on a decade-scale time machine, every audited write blocked).
--
-- HOW. Each directive runs install/db/id_widening.ts after the server serves:
-- twin column + insert trigger, a batched resumable backfill, a validated NOT
-- NULL check, CONCURRENT twins of every index naming the id, then one short
-- catalogue swap. A fresh install (the seed already says bigint) answers at once.
-- Cost and duration: engineering/PRODUCTION.md → "Log id widening".
--
-- RELEASE. Incompatible, yet in 7.0.0: the owner's seal ruling of 2026-12-13
-- (install/db/migrations.sealed.json `rulings`; v7 is pre-stable).
--
-- ONLINE MIGRATION: the backfill and the index twins are full-heap work on shared log tables.

SELECT dedalo_widen_id_column('matrix_time_machine', 'id');
SELECT dedalo_widen_id_column('matrix_activity', 'id');
SELECT dedalo_widen_id_column('matrix_activity_diffusion', 'id');
