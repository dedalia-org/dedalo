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

## Addendum 2026-12-17 — the record KEY is proven like a column (RCZ-201)

RCY-273 proved every client column a statement interpolates, but not the implicit `section_id`
key. A published table without it (`publication_schema`: `id`, `data`, listed by `GET /{db}/tables`)
turned each by-id read into MariaDB 1054, a logged `500`. Now, before any read:
- `GET /{db}/tables/<keyless>/records/{id}` and its `fragments` / `av-fragments` (REST and MCP):
  **`404`** `not-found`, detail "(the table has no section_id: its records are not addressable by id)".
- a caller-named resolve target without the key — a plain target, a `table.column` target whose
  column is not a sole-column UNIQUE key, an explicit `resolve_inverse_relations` map value:
  **`400`** `validation-error` "`<parameter>` target table "`<t>`" has no section_id…".
- a data-named one (an `auto` link's table, a `true`-map entry): dropped like an unpublished table.
Gate: `publication/server_api/v2/tests/record-key.test.ts` (a seam that answers any statement by
`section_id` on the key-less table with a 1054 — none is sent). No re-harvest.

## Addendum 2026-12-17 — an `auto` level descends (RCZ-173)

RCY-279's recursion was reached only by a fixed target: an `auto` level placed its linked rows
and returned, so `{"link":"auto","link.documentos":"image"}` (and nested `"a.b":"auto"` with
`"a.b.c"`) answered `200` with every deeper cell left as its raw stored ids. Now an `auto` level
runs the same descent over the rows of every table its links reach, before they are placed —
what querying.md ("Every level the path passes through is resolved") and openapi already said.
Gate: `publication/server_api/v2/tests/resolve-depth.test.ts` 'an `auto` level descends like any
other' (links into two tables; the nested form). No re-harvest.
