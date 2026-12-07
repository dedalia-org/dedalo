# WC-2026-12-07-publication-api-v2-resolve-failures-propagate — Publication API v2: relation resolution failures are loud or dropped, never a raw cell under a 200

- **Date:** 2026-12-07 (TODO-109; live repro `eventos/51` `documentos → image`, whose read fails on a
  date value — the root cause is TODO-106, still open).
- **Decision:** `publication/server_api/v2/src/services/resolve.service.ts` drops the "resolution is
  DECORATION, never a failure mode" contract for **LOUD OR DROPPED** (header rules 1-7). Every
  catch that swallowed a read failure now wraps it (`asResolutionFailure`) into the new
  `RelationResolutionError` (`src/errors.ts`); the parse catches (shape) stay.
- **Shape before → after** (`resolve_relations` incl. dotted nested keys and `auto` links,
  `resolve_inverse_relations`; REST, `/batch` sub-queries and MCP):
  - **a read that fails on an existing table** (driver/SQL error, an undecodable value): `200` with
    the column left as its raw id array (cacheable: ETag + `Cache-Control: public`) → `500`
    `https://dedalo.dev/api/problems/relation-resolution-failed`, title `Relation Resolution
    Failed`, `detail` `Could not resolve "<path>" → "<target>"`, extension member
    `relation: {path, target}` — `path` = the column, `a.b` when nested, `dd_relations` for
    inverse; `target` = the table, `auto:<table>` for a link. The driver error is the `cause`,
    logged (HTTP and MCP), never on the wire. Not cacheable (only a `200` is). MCP: the tool
    result `Error: Could not resolve "<path>" → "<target>"`. A `NotFoundError` raised mid-resolution
    is wrapped too — never a `404` about the URL.
  - **inverse read failure**: the locator silently dropped under `200` → the same `500`.
  - **a target table the CALLER names that does not exist** (a forward target, the implicit dotted
    prefix `eventos → eventos`, a nested target, an explicit inverse map value): silent no-op under
    `200` → `400` `validation-error`, `resolve_relations target table "<t>" does not exist` (or
    `resolve_inverse_relations …`), before any resolution read (resolution runs after the primary
    read: a `404` record or a `limit=0` search answers first, the map unchecked).
  - **an `auto` link to a table that was not published**: the raw link string → `[]`.
  - **a `publication_schema` (`true`) table that was not published**: the locator dropped (as
    before, now by an existence check, not a swallowed failure); a non-identifier value there is a
    corrupt publication → `500` `relation-resolution-failed`.
- **Unchanged:** a missing related row is dropped in place, order kept (TODO-107); all missing →
  `[]`. A request stop (`413`/`429`/`504`) passes through unwrapped. SHAPE is not failure: a holder
  without the column, a cell that is not a JSON array or holds no ids of the match type, a
  malformed locator/link, an `auto` link whose stored table name is not an identifier, an inverse
  tipo absent from the map — returned as stored / skipped.
- **Supersedes** the "a failing read leaves the column raw" clause of
  `WC-2026-12-07-publication-api-v2-resolve-keeps-order` (addendum there).
- **Compatibility:** none carried. A client reusing one map across tables, or misspelling a
  target, now gets the `400` — the intended correction. Until TODO-106 lands, the `eventos/51`
  repro turns from a wrong `200` into an honest `500` naming the column.
- **Gate:** `publication/server_api/v2/tests/resolve-failures.test.ts` (forward/nested/auto/inverse
  failures → 500 with path+target; unknown caller tables → 400 with zero data reads; unpublished
  data tables dropped; stops unwrapped; NotFoundError → 500; HTTP/batch/MCP wire; the
  catch-allowlist ratchet over resolve.service.ts); flipped: `tests/request-stop.test.ts` (control
  leg), `tests/resolve-order.test.ts` (auto), `tests/response-bounds.test.ts` (unknown target → 400);
  `tests/errors.test.ts`, `tests/error-handler.test.ts` (cause logged, not disclosed). No parity gate
  covers v2; no fixture re-harvest.
