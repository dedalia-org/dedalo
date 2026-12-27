# WC-2026-12-26-publication-api-v1-id-and-order — API v1 reads `section_id` for `id`, and sorts by it

- **Date:** 2026-12-26 (the default order: 2026-12-25).
- **Decision:** owner request (websites made for v6 databases must work on v7 ones). Code:
  `publication/server_api/v1/common/class.web_data.php` (`build_rows_query`, `default_order`,
  `id_to_section_id`, `table_lacks_id`).
- **Shape before (PHP):** a request without `order` was sorted by `id`; a request naming `id` on a
  table without that column (every table created by v7) failed.
- **Shape after:** a request without `order` is sorted by `section_id`. A UNION is only sorted by a
  column of its result: `section_id` when selected (or `*`), else `id` when selected, else no
  order. On a table with `section_id` and no `id`, a request naming `id` reads `section_id`, under
  the name `id`.
- **Unchanged:** a table that has `id` is read as before when the request names it.
- **Seen by a client:** on v6 tables the rows of a request without `order` come by record, not by
  row number; the order of the languages of one record is not defined.
- **Refused first:** `db_name` is checked before any other option, because reading the columns of a
  table opens a connection to that database.
- **Gate reconciliation:** no fixture edit. Gate: `test/unit/publication_api_v1_web_data_native.test.ts`
  (runs `publication/server_api/v1/test/web_data_Test.php` with the PHP CLI).
