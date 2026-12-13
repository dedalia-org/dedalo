-- 0020 — the inverse lookup's covering index on matrix_relation_index, ONLINE
-- (RC deep audit, C1 hand-over; owner ruling 2026-12-13 "Yes, online index").
--
-- WHY. The inverse readers (who points at this record — related lists, the
-- relation_index cells, deep-path hops, observer reconciles) filter on the
-- target and page or de-duplicate on the REFERRING record (section_id,
-- section_tipo). matrix_relation_index_target_idx is (target_section_tipo,
-- target_section_id, from_component_tipo): it finds the rows, but every
-- referrer then comes from the heap and is sorted — on a hub record (a
-- thesaurus term, a place, a person referenced by tens of thousands of records)
-- that is the whole fallback on every page.
--
-- THE INDEX. (target_section_tipo, target_section_id, section_id, section_tipo):
-- the target equality, then the referrer in page order — an index-only scan
-- answers both the page and the DISTINCT. Built CONCURRENTLY after the server
-- serves (no write lock on the relation sync trigger's table); every reader is
-- correct without it, only slower until it lands. Declared in
-- src/core/db/db_pg_definitions.json (matrix_relation_index_referrer_idx).
--
-- ONLINE MIGRATION: a full-heap index build on the shared relation index never holds the listener.

CREATE INDEX CONCURRENTLY IF NOT EXISTS matrix_relation_index_referrer_idx ON matrix_relation_index USING btree (target_section_tipo, target_section_id, section_id, section_tipo);
ANALYZE matrix_relation_index;
