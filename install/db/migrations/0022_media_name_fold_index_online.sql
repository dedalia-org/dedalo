-- 0022 — the media-name check's index, ONLINE (RDA-175; owner decision 2026-12-23).
--
-- WHY. A component_image with `properties.image_id` names its files by a value the
-- curator types, and two records may not name one file. The volume decides what is
-- "one": APFS, SMB and a Docker Desktop mount read `MI-001` and `mi-001`, and an
-- accent composed or decomposed, as the same name. So every save, upload, CSV row
-- and restored record asks which records hold the name FOLDED (NFC + lower case),
-- and no index answered it: each one read the whole section, inside its transaction.
--
-- THE INDEX. One GIN key per stored value of the `string` column, folded. Values
-- past 255 characters, or holding a quote or a backslash, are left out: the check
-- asks the index only for names it is certain to hold (src/core/db/matrix.ts
-- foldedHolderSql) and rechecks the component and the value on the row. No
-- function of ours is in the expression, so the previous code is untouched by it.
--
-- Built CONCURRENTLY after the server serves; the check is correct without it, only
-- slower until it lands. Declared in src/core/db/db_pg_definitions.json
-- (all_matrix_string_fold_idx).
--
-- ONLINE MIGRATION: full-heap index builds on the content tables never hold the listener.

CREATE INDEX CONCURRENTLY IF NOT EXISTS matrix_string_fold_idx ON matrix USING gin ((string_to_array(regexp_replace(lower(normalize(jsonb_path_query_array(string, '$.*[*].value ? (@.type() == "string" || @.type() == "number" || @.type() == "boolean").string() ? (@ like_regex "^[^\"\\\\]{1,255}$")')::text, NFC) COLLATE "pg_c_utf8"), '^\["|"\]$', '', 'g'), '", "')));
ANALYZE matrix;
CREATE INDEX CONCURRENTLY IF NOT EXISTS matrix_activities_string_fold_idx ON matrix_activities USING gin ((string_to_array(regexp_replace(lower(normalize(jsonb_path_query_array(string, '$.*[*].value ? (@.type() == "string" || @.type() == "number" || @.type() == "boolean").string() ? (@ like_regex "^[^\"\\\\]{1,255}$")')::text, NFC) COLLATE "pg_c_utf8"), '^\["|"\]$', '', 'g'), '", "')));
ANALYZE matrix_activities;
CREATE INDEX CONCURRENTLY IF NOT EXISTS matrix_dataframe_string_fold_idx ON matrix_dataframe USING gin ((string_to_array(regexp_replace(lower(normalize(jsonb_path_query_array(string, '$.*[*].value ? (@.type() == "string" || @.type() == "number" || @.type() == "boolean").string() ? (@ like_regex "^[^\"\\\\]{1,255}$")')::text, NFC) COLLATE "pg_c_utf8"), '^\["|"\]$', '', 'g'), '", "')));
ANALYZE matrix_dataframe;
CREATE INDEX CONCURRENTLY IF NOT EXISTS matrix_dd_string_fold_idx ON matrix_dd USING gin ((string_to_array(regexp_replace(lower(normalize(jsonb_path_query_array(string, '$.*[*].value ? (@.type() == "string" || @.type() == "number" || @.type() == "boolean").string() ? (@ like_regex "^[^\"\\\\]{1,255}$")')::text, NFC) COLLATE "pg_c_utf8"), '^\["|"\]$', '', 'g'), '", "')));
ANALYZE matrix_dd;
CREATE INDEX CONCURRENTLY IF NOT EXISTS matrix_hierarchy_string_fold_idx ON matrix_hierarchy USING gin ((string_to_array(regexp_replace(lower(normalize(jsonb_path_query_array(string, '$.*[*].value ? (@.type() == "string" || @.type() == "number" || @.type() == "boolean").string() ? (@ like_regex "^[^\"\\\\]{1,255}$")')::text, NFC) COLLATE "pg_c_utf8"), '^\["|"\]$', '', 'g'), '", "')));
ANALYZE matrix_hierarchy;
CREATE INDEX CONCURRENTLY IF NOT EXISTS matrix_hierarchy_main_string_fold_idx ON matrix_hierarchy_main USING gin ((string_to_array(regexp_replace(lower(normalize(jsonb_path_query_array(string, '$.*[*].value ? (@.type() == "string" || @.type() == "number" || @.type() == "boolean").string() ? (@ like_regex "^[^\"\\\\]{1,255}$")')::text, NFC) COLLATE "pg_c_utf8"), '^\["|"\]$', '', 'g'), '", "')));
ANALYZE matrix_hierarchy_main;
CREATE INDEX CONCURRENTLY IF NOT EXISTS matrix_indexations_string_fold_idx ON matrix_indexations USING gin ((string_to_array(regexp_replace(lower(normalize(jsonb_path_query_array(string, '$.*[*].value ? (@.type() == "string" || @.type() == "number" || @.type() == "boolean").string() ? (@ like_regex "^[^\"\\\\]{1,255}$")')::text, NFC) COLLATE "pg_c_utf8"), '^\["|"\]$', '', 'g'), '", "')));
ANALYZE matrix_indexations;
CREATE INDEX CONCURRENTLY IF NOT EXISTS matrix_langs_string_fold_idx ON matrix_langs USING gin ((string_to_array(regexp_replace(lower(normalize(jsonb_path_query_array(string, '$.*[*].value ? (@.type() == "string" || @.type() == "number" || @.type() == "boolean").string() ? (@ like_regex "^[^\"\\\\]{1,255}$")')::text, NFC) COLLATE "pg_c_utf8"), '^\["|"\]$', '', 'g'), '", "')));
ANALYZE matrix_langs;
CREATE INDEX CONCURRENTLY IF NOT EXISTS matrix_layout_string_fold_idx ON matrix_layout USING gin ((string_to_array(regexp_replace(lower(normalize(jsonb_path_query_array(string, '$.*[*].value ? (@.type() == "string" || @.type() == "number" || @.type() == "boolean").string() ? (@ like_regex "^[^\"\\\\]{1,255}$")')::text, NFC) COLLATE "pg_c_utf8"), '^\["|"\]$', '', 'g'), '", "')));
ANALYZE matrix_layout;
CREATE INDEX CONCURRENTLY IF NOT EXISTS matrix_layout_dd_string_fold_idx ON matrix_layout_dd USING gin ((string_to_array(regexp_replace(lower(normalize(jsonb_path_query_array(string, '$.*[*].value ? (@.type() == "string" || @.type() == "number" || @.type() == "boolean").string() ? (@ like_regex "^[^\"\\\\]{1,255}$")')::text, NFC) COLLATE "pg_c_utf8"), '^\["|"\]$', '', 'g'), '", "')));
ANALYZE matrix_layout_dd;
CREATE INDEX CONCURRENTLY IF NOT EXISTS matrix_list_string_fold_idx ON matrix_list USING gin ((string_to_array(regexp_replace(lower(normalize(jsonb_path_query_array(string, '$.*[*].value ? (@.type() == "string" || @.type() == "number" || @.type() == "boolean").string() ? (@ like_regex "^[^\"\\\\]{1,255}$")')::text, NFC) COLLATE "pg_c_utf8"), '^\["|"\]$', '', 'g'), '", "')));
ANALYZE matrix_list;
CREATE INDEX CONCURRENTLY IF NOT EXISTS matrix_nexus_string_fold_idx ON matrix_nexus USING gin ((string_to_array(regexp_replace(lower(normalize(jsonb_path_query_array(string, '$.*[*].value ? (@.type() == "string" || @.type() == "number" || @.type() == "boolean").string() ? (@ like_regex "^[^\"\\\\]{1,255}$")')::text, NFC) COLLATE "pg_c_utf8"), '^\["|"\]$', '', 'g'), '", "')));
ANALYZE matrix_nexus;
CREATE INDEX CONCURRENTLY IF NOT EXISTS matrix_nexus_main_string_fold_idx ON matrix_nexus_main USING gin ((string_to_array(regexp_replace(lower(normalize(jsonb_path_query_array(string, '$.*[*].value ? (@.type() == "string" || @.type() == "number" || @.type() == "boolean").string() ? (@ like_regex "^[^\"\\\\]{1,255}$")')::text, NFC) COLLATE "pg_c_utf8"), '^\["|"\]$', '', 'g'), '", "')));
ANALYZE matrix_nexus_main;
CREATE INDEX CONCURRENTLY IF NOT EXISTS matrix_notes_string_fold_idx ON matrix_notes USING gin ((string_to_array(regexp_replace(lower(normalize(jsonb_path_query_array(string, '$.*[*].value ? (@.type() == "string" || @.type() == "number" || @.type() == "boolean").string() ? (@ like_regex "^[^\"\\\\]{1,255}$")')::text, NFC) COLLATE "pg_c_utf8"), '^\["|"\]$', '', 'g'), '", "')));
ANALYZE matrix_notes;
CREATE INDEX CONCURRENTLY IF NOT EXISTS matrix_ontology_string_fold_idx ON matrix_ontology USING gin ((string_to_array(regexp_replace(lower(normalize(jsonb_path_query_array(string, '$.*[*].value ? (@.type() == "string" || @.type() == "number" || @.type() == "boolean").string() ? (@ like_regex "^[^\"\\\\]{1,255}$")')::text, NFC) COLLATE "pg_c_utf8"), '^\["|"\]$', '', 'g'), '", "')));
ANALYZE matrix_ontology;
CREATE INDEX CONCURRENTLY IF NOT EXISTS matrix_ontology_main_string_fold_idx ON matrix_ontology_main USING gin ((string_to_array(regexp_replace(lower(normalize(jsonb_path_query_array(string, '$.*[*].value ? (@.type() == "string" || @.type() == "number" || @.type() == "boolean").string() ? (@ like_regex "^[^\"\\\\]{1,255}$")')::text, NFC) COLLATE "pg_c_utf8"), '^\["|"\]$', '', 'g'), '", "')));
ANALYZE matrix_ontology_main;
CREATE INDEX CONCURRENTLY IF NOT EXISTS matrix_profiles_string_fold_idx ON matrix_profiles USING gin ((string_to_array(regexp_replace(lower(normalize(jsonb_path_query_array(string, '$.*[*].value ? (@.type() == "string" || @.type() == "number" || @.type() == "boolean").string() ? (@ like_regex "^[^\"\\\\]{1,255}$")')::text, NFC) COLLATE "pg_c_utf8"), '^\["|"\]$', '', 'g'), '", "')));
ANALYZE matrix_profiles;
CREATE INDEX CONCURRENTLY IF NOT EXISTS matrix_projects_string_fold_idx ON matrix_projects USING gin ((string_to_array(regexp_replace(lower(normalize(jsonb_path_query_array(string, '$.*[*].value ? (@.type() == "string" || @.type() == "number" || @.type() == "boolean").string() ? (@ like_regex "^[^\"\\\\]{1,255}$")')::text, NFC) COLLATE "pg_c_utf8"), '^\["|"\]$', '', 'g'), '", "')));
ANALYZE matrix_projects;
CREATE INDEX CONCURRENTLY IF NOT EXISTS matrix_test_string_fold_idx ON matrix_test USING gin ((string_to_array(regexp_replace(lower(normalize(jsonb_path_query_array(string, '$.*[*].value ? (@.type() == "string" || @.type() == "number" || @.type() == "boolean").string() ? (@ like_regex "^[^\"\\\\]{1,255}$")')::text, NFC) COLLATE "pg_c_utf8"), '^\["|"\]$', '', 'g'), '", "')));
ANALYZE matrix_test;
CREATE INDEX CONCURRENTLY IF NOT EXISTS matrix_tools_string_fold_idx ON matrix_tools USING gin ((string_to_array(regexp_replace(lower(normalize(jsonb_path_query_array(string, '$.*[*].value ? (@.type() == "string" || @.type() == "number" || @.type() == "boolean").string() ? (@ like_regex "^[^\"\\\\]{1,255}$")')::text, NFC) COLLATE "pg_c_utf8"), '^\["|"\]$', '', 'g'), '", "')));
ANALYZE matrix_tools;
CREATE INDEX CONCURRENTLY IF NOT EXISTS matrix_users_string_fold_idx ON matrix_users USING gin ((string_to_array(regexp_replace(lower(normalize(jsonb_path_query_array(string, '$.*[*].value ? (@.type() == "string" || @.type() == "number" || @.type() == "boolean").string() ? (@ like_regex "^[^\"\\\\]{1,255}$")')::text, NFC) COLLATE "pg_c_utf8"), '^\["|"\]$', '', 'g'), '", "')));
ANALYZE matrix_users;
