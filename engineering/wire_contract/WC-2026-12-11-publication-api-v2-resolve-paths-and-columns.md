# WC-2026-12-11-publication-api-v2-resolve-paths-and-columns — Publication API v2: resolve paths nest to depth 3; client-named columns are proven and typed

- **Date:** 2026-12-11 (RC deep audit RCY-279 / RCY-273, Phase C lane C6-V2).
- **Decision:** `publication/server_api/v2/src/services/resolve.service.ts` and `search.service.ts`.
- **Shape before → after** (REST list / record / search and the MCP tools that take `resolve_relations`;
  the text/AV fragment doors for `?column=`):
  - **`resolve_relations` key with two dots** (`{"eventos.documentos.image":"image"}`): `eventos`
    resolved, every `documentos` cell left as its raw stored ids, `image` never read — under a `200`
    → every level resolved (`MAX_RESOLVE_DEPTH` = 3, as documented). Each level the path passes
    through that the caller did not name is resolved against the same-named table
    (`eventos.documentos → documentos`); one the caller named keeps its target.
  - **a deeper key or an empty segment** (`a.b.c.d`, `a..b`): silently not resolved → `400`
    `validation-error` naming `MAX_RESOLVE_DEPTH`, before any resolution read.
  - **a `table.column` target whose column does not exist** (`informant.nosuch`): `500`
    `relation-resolution-failed` (MariaDB 1054, logged with its stack) → `400` `validation-error`
    before any resolution read (contract rule 1, as for a missing table).
  - **a `table.<DATE column>` target**: the non-unique tally's `match_value` read raw → an Invalid
    Date → `500` → read as its stored text (`1984-00-00`), the notice's `value` likewise.
  - **fragments `?column=<DATE/DATETIME column>`**: read raw → Invalid Date → unhandled `500` → read
    as its stored text, the passage cut from it (WC-2026-12-07-publication-api-v2-dates-as-stored,
    now on this door too).
- **Compatibility:** none carried — each "before" was a silent raw cell or a server error.
- **Gate:** `publication/server_api/v2/tests/resolve-depth.test.ts` (a.b.c resolved at every level,
  explicit middle target wins, depth-4 and empty segments `400`); `tests/client-columns.test.ts`
  (unknown target column `400`, DATE target tally, DATE fragments column `200`). No parity gate covers
  v2; no fixture re-harvest.
