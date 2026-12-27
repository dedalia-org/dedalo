# WC-2026-12-27-publication-api-v1-database-names — a requested `db_name` never allows itself

- **Date:** 2026-12-27 (RC1 VM check, Ubuntu 26, finding 1).
- **Decision:** the existing rule SEC-057 (a request may only name a declared database), which did not hold.
  Code: `publication/server_api/v1/common/class.web_data.php` (`allowed_databases`, `is_allowed_database`).
- **Shape before:** with neither `API_ALLOWED_DATABASES` nor `API_WEB_USER_CODE_MULTIPLE`, the allowlist was
  the `MYSQL_*_DATABASE_CONN` constants, which the sample config file builds from the request's `db_name`.
  Every name was accepted, as `db_name` of the options or of the request itself.
- **Shape after:** the list is `API_ALLOWED_DATABASES`, else the names of `API_WEB_USER_CODE_MULTIPLE`, and
  always the config's `$DEFAULT_DDBB`. The constants count only in a config file without any of the three.
  Both functions that connect ask the same list, so a name that arrives through the constants is refused
  too: `Illegal db_name` (rows), `Illegal database name` (the rest).
- **Gate:** `publication/server_api/v1/test/web_data_Test.php` (`test_a_requested_name_never_allows_itself`),
  run by `test/unit/publication_api_v1_web_data_native.test.ts` (class: an allowlist read from the request).
