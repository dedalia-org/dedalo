-- 0018 — dedalo_ts_record_generation.epoch_tm_id becomes bigint (RC deep audit E9, 2026-12-13).
--
-- WHY. epoch_tm_id holds a matrix_time_machine.id, which 0019 widens to bigint:
-- an integer here would refuse the epoch of any record reborn past id 2^31-1.
-- TS-owned and sparse (a row per REBORN record only), so the type change's
-- rewrite is a handful of rows under a bounded lock wait.

SET LOCAL lock_timeout = '5s';
ALTER TABLE IF EXISTS dedalo_ts_record_generation ALTER COLUMN epoch_tm_id TYPE bigint;
