# WC-2026-12-06-publication-api-v2-resolve-honours-lang — Publication API v2: resolved relations honour the request `lang`

- **Date:** 2026-12-06 (TODO-101; live reports on `web_maternidades_robadas`, `web_mujer_y_memoria`, `web_madres_e_hijas`).
- **Decision:** the request `lang` is threaded through every relation-resolution level
  (`publication/server_api/v2/src/services/resolve.service.ts` `fetchRowsByIds`): a target table
  that has a `lang` column is read with `AND lang = ?`.
- **Shape before → after** (`resolve_relations` incl. dotted nested keys and `auto` links,
  `resolve_inverse_relations`; records list/get and fulltext search, REST and MCP alike):
  - **with `lang`**: every language variant of each related row was returned and merged into one
    array (each locator once per language, nested levels too). → one row per locator, that
    language only, at every level. A related record with no variant in that language is absent.
  - **target table without `lang`** (thesaurus): unchanged — resolved, never a `400`.
- **Unchanged:** without `lang`, all variants come back.
- **Compatibility:** none carried; a client that de-duplicated or picked `[0]` now gets the
  requested language directly.
- **Gate:** `publication/server_api/v2/tests/resolve-lang.test.ts` (top level, explicit and implicit
  nested, `auto`, inverse, monolingual target, no-lang control, `getRecord` wiring). No parity gate
  covers v2; no fixture re-harvest.
