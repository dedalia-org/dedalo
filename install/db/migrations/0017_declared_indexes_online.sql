-- 0017 — the ONLINE twin of 0006_declared_indexes.sql (RC deep audit E10 / RCY-178, 2026-12-13).
--
-- WHY. 0006 builds four indexes on matrix_activity / matrix_time_machine
-- NON-concurrently, as a boot file — sealed before the ONLINE class existed
-- (2026-09-27). Its IF NOT EXISTS statements are no-ops once built, but a
-- database migrated from Dédalo v6 reaches its first v7 boot with 0006 still
-- pending: there it was a full-heap build per index, pre-listen, under a SHARE
-- lock on a decade-scale time machine (tens of minutes on 50M rows), with the
-- socket closed — read as a hang by an operator and as a dead server by the
-- systemd watchdog.
--
-- THE TWIN. 0006 is sealed (its bytes cannot change), so the boot runner
-- SUPERSEDES it (install/db/migrate.ts SUPERSEDED_BY_ONLINE): when 0006 is
-- pending it is RECORDED without running, and the same four indexes — same
-- names, same definitions — are built here, in the background once the server
-- serves, CONCURRENTLY (no write lock on the live tables), ANALYZE after. An
-- install that already ran 0006 holds every index VALID, so each statement is a
-- no-op there. Every reader is correct without them, only slower until they land.
--
-- Gate: test/unit/migration_online_twin_native.test.ts (the twin declares
-- exactly 0006's indexes; the runner records a superseded file without running
-- it; the online runner builds the four indexes).
--
-- ONLINE MIGRATION: full-heap index builds on shared tables never hold the listener.

CREATE INDEX CONCURRENTLY IF NOT EXISTS matrix_activity_who_ts_idx ON matrix_activity ((relation->'dd543'->0->>'section_id'), (relation->'dd543'->0->>'section_tipo'), "timestamp" DESC, id DESC);
ANALYZE matrix_activity;

CREATE INDEX CONCURRENTLY IF NOT EXISTS matrix_time_machine_timestamp_date_id_idx ON "matrix_time_machine" USING btree ("timestamp", id DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS matrix_time_machine_section_id_idx ON "matrix_time_machine" USING btree (section_id);

CREATE INDEX CONCURRENTLY IF NOT EXISTS matrix_time_machine_record_history_idx ON "matrix_time_machine" (section_tipo, section_id DESC, id DESC);
ANALYZE matrix_time_machine;
