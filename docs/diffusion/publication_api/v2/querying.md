# Querying records (v2)

How to filter, sort, paginate, narrow by language and resolve relations on the v2 record-listing and search endpoints.

The record-listing endpoint `GET /{db}/tables/{table}/records` is the main query model of the API. It accepts a small set of query-string parameters that map directly to a parameterised, read-only SQL query. The same filtering, pagination and resolution parameters are reused (with some restrictions) by the fulltext search endpoint and the single-record endpoint.

!!! info "Read-only and parameter-bound"
    Every value you send is bound as a `?` placeholder; identifiers (field names, sort fields, table and column names) are re-validated against `^[A-Za-z_][A-Za-z0-9_]*$` and back-tick quoted before they touch SQL. There is no write path. See [HTTP semantics](http_semantics.md) for the security and caching contract.

## Parameter overview

| Parameter | Type | Default | Applies to | Notes |
| --- | --- | --- | --- | --- |
| `filter[field][op]` | string | — | list, (`filter` not on search) | Bracketed filter; `op` defaults to `eq`. Repeat to `AND`, up to 25. |
| `sort` | string | — | list | Comma-separated, up to 5 fields; leading `-` = descending. |
| `fields` | string | all columns | list, single | Comma-separated column allowlist. |
| `limit` | integer | `100` | list, search | `0`–`1000`. `0` = count-only. |
| `offset` | integer | `0` | list, search | Rows to skip. Max `100000`. |
| `count` | boolean | `false` | list, search | Adds `pagination.total` via an extra `COUNT(*)`. |
| `lang` | string | — | list, single, search | `lg-xxx` format. Rejected on tables without a `lang` column. |
| `lang` | string | — | fragments, av-fragments | `lg-xxx` format. Ignored on tables without a `lang` column. |
| `resolve_relations` | JSON string | — | list, single, search | Forward relation resolution. |
| `resolve_inverse_relations` | `true` \| JSON string | — | list, single, search | Resolves the `dd_relations` column. |

A parameter sent empty (`?limit=`, or `"limit": ""` in a [batch](batch.md) `params` object or an MCP tool call) is treated as absent: its default applies. An empty `limit` is therefore the default page of 100 rows, never the count-only `limit=0`, and an empty `tag_id` on the [indexation fragment](endpoints.md) serves the whole transcription.

The single-record endpoint (`GET /{db}/tables/{table}/records/{id}`) accepts only `fields`, `lang`, `resolve_relations` and `resolve_inverse_relations` — no `filter`, `sort`, `limit`, `offset` or `count`. The fulltext search endpoint (`GET /{db}/tables/{table}/search`) accepts `q`, `column`, `lang`, `limit`, `offset`, `count`, `resolve_relations` and `resolve_inverse_relations` (it has no `filter`/`sort`). For the full endpoint catalogue see [endpoints](endpoints.md).

!!! note "URL-encode the brackets"
    Filter parameter names contain `[` and `]`. In a real request these must be percent-encoded: `[` → `%5B`, `]` → `%5D`. The examples below show both the readable form (in prose) and the encoded form (in the `curl` lines).

## Filters

Filters use bracketed query parameters:

```text
filter[field][operator]=value
```

The operator is optional; when omitted it defaults to `eq`:

```text
filter[field]=value            # same as filter[field][eq]=value
```

Filter keys are matched against `^filter\[([^\]]+)\](?:\[([^\]]+)\])?$`; a key that does not match (for example `filter[a][b][c]` or `filter[]`) raises a `400` validation error. The field name is validated against the identifier regex. **Repeated filter parameters are combined with `AND`** — there is no `OR`.

### Operator table

`VALID_OPERATORS` (source: `src/utils/query-params.ts`):

| Operator | SQL | Value |
| --- | --- | --- |
| `eq` | `field = ?` | single |
| `ne` | `field != ?` | single |
| `gt` | `field > ?` | single |
| `gte` | `field >= ?` | single |
| `lt` | `field < ?` | single |
| `lte` | `field <= ?` | single |
| `like` | `field LIKE ?` | single (you supply the `%` wildcards) |
| `in` | `field IN (?, …)` | pipe-separated (`a\|b\|c`), up to 100 |
| `not_in` | `field NOT IN (?, …)` | pipe-separated (`a\|b\|c`), up to 100 |
| `is_null` | `field IS NULL` | none |
| `is_not_null` | `field IS NOT NULL` | none |

Rules:

- `is_null` / `is_not_null` take **no** value (`filter[parent][is_null]=` — the empty value is ignored).
- `in` / `not_in` take **pipe-separated** values; each is trimmed and empties are dropped, and at least one non-empty value is required (`filter[section_id][in]=1|2|3`).
- An unknown operator (e.g. `lke`) returns a `400` listing the valid operators.
- What a comparison means depends on the [type of the column](#filters-and-column-types).
- The [filter bounds](#filter-and-sort-bounds) are refusals (`400`), never a silent cut.

### Filters and column types

`GET /{db}/tables/{table}` gives the type of each column. A value is read by that type:

| Column | `eq`, `ne`, `in`, `not_in` | `gt`, `gte`, `lt`, `lte` |
| --- | --- | --- |
| Numeric (`int`, `tinyint`, `decimal`…) | A number. `true` and `false` mean `1` and `0`. Anything else is a `400`. | The same. |
| `date`, `datetime`, `timestamp` | A whole date, `YYYY-MM-DD`, with an optional time after it. A date published without a month or day is matched as stored (`1936-00-00`). Anything else is a `400`. | A year (`1936`), a month (`1936-05`) or a whole date, with an optional time. Anything else is a `400`. |
| Any other (text) | Compared as text. | A plain number (`-150`, `2.5`) is compared as a number, with the cells that begin with a number. Any other value is compared as text. |

A year or a month in a range stands for the **whole period**: `gte` and `lt` count from its start, `lte` and `gt` from its end. So `filter[date][gte]=1936&filter[date][lte]=1939` returns everything dated from 1936 to the end of 1939, including records dated only by year. On a `datetime` or `timestamp` column a day is a period too, and lasts until midnight.

### Texts with restricted passages

Where the server sets [`RESTRICTED_TERMS`](security.md#restricted-passages), a record whose text holds a restricted passage meets no filter on that column (`ne` and `not_in` included), is not in their counts, and sorts as an empty value. Only `is_null` and `is_not_null` still answer for it.

### Filter and sort bounds

| Bound | Limit |
| --- | --- |
| Filters in one request (`lang` is not counted) | 25 |
| Values in one `in` / `not_in` list | 100 |
| Length of one value | 1024 characters |
| Length of a `like` pattern | 256 characters |
| Wildcards (`%`, `_`) in a `like` pattern | 6 |
| Fields in `sort` | 5 |

A request past any of them answers `400`.

### Examples

```bash
# Equality (operator omitted): WHERE `code` = 'OH-001'
curl "http://localhost:3100/publication/server_api/v2/dedalo_web/tables/interview/records?filter%5Bcode%5D=OH-001"

# LIKE with wildcards: WHERE `code` LIKE 'OH-%'
curl "http://localhost:3100/publication/server_api/v2/dedalo_web/tables/interview/records?filter%5Bcode%5D%5Blike%5D=OH-%25"

# IN list: WHERE `section_id` IN (1,2,3)
curl "http://localhost:3100/publication/server_api/v2/dedalo_web/tables/interview/records?filter%5Bsection_id%5D%5Bin%5D=1%7C2%7C3"

# Range (two filters ANDed): dated from 1936 to the end of 1939
curl "http://localhost:3100/publication/server_api/v2/dedalo_web/tables/interview/records?filter%5Bdate%5D%5Bgte%5D=1936&filter%5Bdate%5D%5Blte%5D=1939"

# NULL test (no value): WHERE `parent` IS NULL
curl "http://localhost:3100/publication/server_api/v2/dedalo_web/tables/interview/records?filter%5Bparent%5D%5Bis_null%5D="
```

The readable (unencoded) forms of the above are
`filter[code]=OH-001`, `filter[code][like]=OH-%`, `filter[section_id][in]=1|2|3`,
`filter[date][gte]=1936&filter[date][lte]=1939` and `filter[parent][is_null]=`.

## Sorting

`sort` is a comma-separated list of fields. A leading `-` means descending; otherwise ascending. Each field is re-validated against the identifier regex.

A page is always ordered to the last row: after your fields the server adds `section_id` and then `lang` (those the table has and you did not name), ascending. Rows that tie on your fields therefore keep one order on every page, and paging never repeats or skips one. Search results that tie on `relevance` follow the same rule.

```text
sort=title,-section_id   →   ORDER BY `title` ASC, `section_id` DESC, `lang` ASC
```

```bash
# Newest section_id first
curl "http://localhost:3100/publication/server_api/v2/dedalo_web/tables/interview/records?sort=-section_id"

# Title ascending, then section_id descending
curl "http://localhost:3100/publication/server_api/v2/dedalo_web/tables/interview/records?sort=title,-section_id"
```

## Field selection

`fields` is a comma-separated allowlist of columns to return (each is trimmed and identifier-validated, then back-tick quoted). When omitted, all columns are returned.

```bash
curl "http://localhost:3100/publication/server_api/v2/dedalo_web/tables/interview/records?fields=section_id,code,title"
```

!!! tip "`lang` stays in the projection"
    On a multilingual table the `lang` column is always included in the result even if you do not list it in `fields`, so callers can tell the language variants apart.

!!! note "Which cells come back as JSON"
    The column decides, not the look of the cell. Each publication records every column's output format (`output_format` in the ontology; a relation is JSON unless its field says otherwise). A cell of a JSON column is returned decoded: `[12]` is a list. A cell of any other column is returned as the text it is, even when it looks like JSON: `[1936]` is a supplied date.

    Some columns have no recorded format: every column of a table published before formats were recorded or created by hand, and a field with no `output_format` that publishes a structured value (a link, a date, a geolocation). There, a cell that holds a JSON array or object is returned decoded, and a cell that is only numbers in brackets stays text. Publish the element once to record its formats, and set `output_format` on a field that has none. The API may take up to 30 seconds to see them.

### Unknown columns

Every name in `fields`, `filter` and `sort` must be a real column of the table, checked before any SQL runs. One or more unknown names answer `400 validation-error` (version 1 silently ignored them; version 2 refuses, so a stale column list does not render as blanks). The problem lists **all** unknown names at once, plus the table's real columns in table order, so a client can fix its list in one round trip:

```json
{
  "type": "https://dedalo.dev/api/problems/validation-error",
  "title": "Validation Error",
  "status": 400,
  "detail": "Unknown column(s) \"pdf\", \"imagen\" in table \"games\"",
  "instance": "/publication/server_api/v2/dedalo_web/tables/games/records/18?fields=section_id,pdf,imagen",
  "unknown_columns": ["pdf", "imagen"],
  "valid_columns": ["section_id", "lang", "pdf_resolved", "pdf_title", "images"]
}
```

Inside `/batch` the failing sub-query carries this same problem in its result; its siblings still answer.

## Pagination

- `limit` — page size, `z.coerce.number().int().min(0).max(1000)`, default `100`. The maximum page size is **1000**.
- `offset` — rows to skip, `min(0)`, default `0`, maximum **100000**. A larger one answers `400`.

```bash
# Second page of 50
curl "http://localhost:3100/publication/server_api/v2/dedalo_web/tables/interview/records?limit=50&offset=50"
```

When more pages exist, an RFC 8288 `Link` header carries `rel="next"` / `rel="prev"`:

```text
Link: </publication/server_api/v2/dedalo_web/tables/interview/records?offset=100&limit=100>; rel="next"
```

No `next` is given when it would pass the `offset` maximum. To walk a longer list (a full harvest), page
by `section_id` range instead of by offset: sort by it, pass one `lang`, and give the last `section_id`
you received as the lower bound of the next request.

```bash
curl "http://localhost:3100/publication/server_api/v2/dedalo_web/tables/interview/records?lang=lg-eng&sort=section_id&limit=1000&filter%5Bsection_id%5D%5Bgt%5D=104822"
```

A table holds one row per record **and language**, so without `lang` a page can end in the middle of a
record, and `gt` would skip the rest of its rows. The search endpoint has no `filter`: past the maximum,
narrow the query.

The response envelope always reports the applied window:

```json
{
  "data": [
    { "section_id": 142, "lang": "lg-eng", "code": "OH-142", "title": "…" }
  ],
  "pagination": { "limit": 50, "offset": 50 }
}
```

## Counting

`count=true` adds `pagination.total` by running an extra `COUNT(*)` with the same `WHERE` clause. The flag accepts `true` / `1` (truthy); `false`, `0` and an empty value are false.

```bash
# Records plus the matching total
curl "http://localhost:3100/publication/server_api/v2/dedalo_web/tables/interview/records?filter%5Bdate%5D%5Bgte%5D=1936&count=true"
```

```json
{
  "data": [ … ],
  "pagination": { "limit": 100, "offset": 0, "total": 142 }
}
```

For a **count-only** request, combine `limit=0` with `count=true`: the data query is skipped entirely and only the count runs.

```bash
curl "http://localhost:3100/publication/server_api/v2/dedalo_web/tables/interview/records?limit=0&count=true"
```

```json
{
  "data": [],
  "pagination": { "limit": 0, "offset": 0, "total": 142 }
}
```

!!! warning
    `pagination.total` is present **only** when `count=true`. Without it the field is absent — never assume `total` exists.

## Language narrowing

`lang` is validated against `^lg-[a-z]{2,5}$` (e.g. `lg-eng`, `lg-spa`). On the listing endpoint it adds an equality filter (`WHERE \`lang\` = ?`) so you get one variant per record. Every table Dédalo publishes from a section has the column, thesaurus tables included. One without it (`publication_schema`, or a table created outside Dédalo) **rejects** the parameter with a `400`.

```bash
# Only the English variant of each record
curl "http://localhost:3100/publication/server_api/v2/dedalo_web/tables/interview/records?lang=lg-eng"
```

On the single-record endpoint `lang` narrows the returned array to one variant and the response carries a `Content-Language` header echoing the value. Without `lang`, all language variants are returned (one row per language, ordered by `lang`), and `meta.languages` lists the available variants when the table has a `lang` column.

## Forward relation resolution

`resolve_relations` is a **JSON string** mapping a column to the table whose rows it points to. The column holds a JSON array of `section_id`s (or objects carrying `section_id`); resolution replaces that array with the full target rows.

```json
{ "image": "image" }
```

```bash
# resolve_relations={"image":"image"}
curl "http://localhost:3100/publication/server_api/v2/dedalo_web/tables/interview/records?resolve_relations=%7B%22image%22%3A%22image%22%7D"
```

Three forms are supported:

- **Direct** — `{"image":"image"}`: resolve the `image` column against the `image` table on `section_id`.
- **Match a non-`section_id` column** — the *target* value may use `table.column` to match on a different column, e.g. `{"birthplace_id":"location.term_id"}`. Each id resolves to **one record**. On a column that alone carries a unique index that is the only match. On any other column — including one unique only together with `lang`, where each language row may belong to a different record — an id can match several records: the **last** one wins — the highest `section_id` — with all its language rows (only the `lang` variant when the request names one) whose value equals the id under the column's collation (so `abc` also meets `ABC` on a case-insensitive column), and the response says so in a `notices` entry (see below); the server also logs a warning. The answer is the same on every request. The target column may be of any type, long text included, and a low-cardinality column (a published boolean or year) still returns one record per id, never most of the table.
- **Nested (dot in the key)** — `{"eventos.documentos":"image"}`: resolve `eventos`, then resolve the `documentos` column inside each resolved `eventos` row against `image`. A key is a path of up to three columns (`{"eventos.documentos.image":"image"}` resolves `eventos`, then `documentos`, then `image`). Every level the path passes through is resolved: a level you did not name is resolved against the same-named table (`eventos → eventos`, `eventos.documentos → documentos`); one you did name keeps your target. A deeper path, or one with an empty segment (`a..b`), is a `400`. The levels you did not name count towards the 10 columns one request may resolve; past that, the `400` lists them.
- **Auto** — `{"link":"auto"}`: for "link" columns whose cell value is an object like `{"table":"interview","section_id":1}`, the target table is read from the value itself and resolved dynamically. The column is replaced by the linked rows, also in a nested key (`{"eventos.link":"auto"}`).

**Language.** With `lang`, every resolved row — nested levels, `auto` links and inverse relations included — is that language variant only, so each referenced id yields one row. A related record with no variant in that language is omitted (there is no fallback language). Without `lang`, every variant of each related record is returned. A target table without a `lang` column (one created outside Dédalo) is resolved as is; the `lang` is not an error there.

**Order.** Resolved rows follow the order of the stored relation, at every nesting level — the relation's order is editorial data (a timeline, a document sequence), never the database's. A repeated id resolves once, at its first position; an id with no published row is omitted without moving the rest. Without `lang`, the variants of an id sit together at that id's position.

A response whose resolution had to choose or to leave something out carries a top-level `notices` array (absent when there is nothing to report), on the record list, the single record and the search, and in the MCP `search_records`, `get_record` and `fulltext_search` results:

```json
"notices": [
  {
    "code": "resolve.non_unique_match",
    "table": "location",
    "column": "term_id",
    "value": "es1_23",
    "matches": 3,
    "kept_section_id": 41,
    "message": "resolve_relations: \"location.term_id\" is not unique — value \"es1_23\" matched 3 records; resolved the last (section_id 41)"
  }
]
```

A notice is not an error: the request succeeded, and the other matching records were not returned. Adding a unique index on the column removes the ambiguity.

One response carries at most one notice per table, column and value (values equal under the column's collation are one value), however many rows or nesting levels met it (`matches` is the largest count seen). It carries at most `50` such notices (`MAX_RESOLVE_NOTICES`); past that, one `resolve.notices_suppressed` entry counts the rest (`suppressed`), and the server log stops at the same point. A `value` longer than `200` characters (`MAX_NOTICE_VALUE_CHARS`) is cut and ends in `…`, in the notice and the log. Each notice counts as a row against the request's row and data budget.

A relation cell naming more than `50` records is cut to its first `50`, in stored order, and one `resolve.truncated` entry per column says so:

```json
"notices": [
  {
    "code": "resolve.truncated",
    "column": "eventos",
    "records": 2,
    "omitted": 14,
    "message": "\"eventos\": 2 record(s) have more than 50 related records; the first 50 of each were resolved, 14 omitted"
  }
]
```

`column` is the path of the relation (`eventos.documentos` when nested), `records` counts the cells that were cut and `omitted` the records left out in all of them. To read the rest, ask for the record without resolving that column: the cell then holds every id.

!!! note "Resolution bounds"
    Nested resolution is capped at depth `3` (`MAX_RESOLVE_DEPTH`, a key of at most three columns — a deeper one is a `400`) and each cell resolves at most `50` referenced ids (`MAX_RESOLVE_ROWS`; a longer one raises the `resolve.truncated` notice); each resolve statement returns at most `32` rows per id (one per language variant, `MAX_RESOLVE_ROWS_PER_ID`), and every resolved row the response carries counts against the request's row and data budget — a row several cells name counts once per cell. A column is read once for the whole page (in statements of at most `50` ids), not once per row. A malformed `resolve_relations` JSON value, or a value that is not a JSON object of string values, returns a `400`.

## Inverse relation resolution

`resolve_inverse_relations` resolves the `dd_relations` column — the inbound locators pointing **at** the current record. Each locator carries a `section_tipo`, which is mapped to a target table.

- Pass `true` (or `1`) to load the `section_tipo`→table mapping from the database's `publication_schema` (cached ~30 s). Every diffusion run of an `sql` element writes that table: its `dd_relations` maps each section the element publishes to its table, and the element's `properties.diffusion.publication_schema` adds or overrides entries. Elements that share a database merge their entries into the one row. A database without the table (published before this was added, or never republished) answers `400` until its next run; pass an explicit map there.
- Or pass a JSON object that maps `section_tipo` to table directly, e.g. `{"rsc170":"interview"}`.

```bash
# Use the publication_schema mapping
curl "http://localhost:3100/publication/server_api/v2/dedalo_web/tables/interview/records?resolve_inverse_relations=true"

# Explicit section_tipo → table map: {"rsc170":"interview"}
curl "http://localhost:3100/publication/server_api/v2/dedalo_web/tables/interview/records?resolve_inverse_relations=%7B%22rsc170%22%3A%22interview%22%7D"
```

After resolution the `dd_relations` column holds the resolved rows. At most `50` distinct related records are resolved per cell (`MAX_RESOLVE_ROWS`): locators outside the map are not counted, and the first 50 in stored order are kept. When a cell held more, the response carries one `resolve.inverse_truncated` notice:

```json
"notices": [
  {
    "code": "resolve.inverse_truncated",
    "records": 2,
    "omitted": 14,
    "message": "resolve_inverse_relations: 2 record(s) have more than 50 mapped inbound relations; the first 50 of each were resolved, 14 omitted"
  }
]
```

`records` counts the cells that were cut and `omitted` the relations left out in all of them. To read the rest, ask for the record without `resolve_inverse_relations`: the cell then holds every locator.

A locator whose `section_tipo` is not in the mapping, whose `true`-mapping table was not published, or whose row does not exist is dropped.

## When resolution fails

Resolution is **loud or dropped**: a successful response never carries a cell left unresolved because its read failed.

| Situation | Outcome |
|---|---|
| A table **you** named does not exist — a `resolve_relations` target, the implied prefix of a dotted key (`eventos.documentos` implies `eventos → eventos`), a nested target, the column of a `table.column` target, a value of an explicit `resolve_inverse_relations` map | `400` `validation-error`, before any resolution read — resolution runs after the primary read, so a request that answers first (a `404` record, a `limit=0` search) never checks the map |
| A table **you** named has no `section_id`, so its records cannot be addressed by id (such as `publication_schema` itself) — a plain target, a `table.column` target whose column is not a unique key, a value of an explicit `resolve_inverse_relations` map | `400` `validation-error`, before any resolution read |
| A table the **data** names was not published, or has no `section_id` — an `auto` link's table, a `publication_schema` entry under `true` | that link resolves to `[]`; that locator is dropped |
| A related row does not exist | dropped in place, the rest keep their order; all missing → `[]` |
| A read fails on an existing table (a database or driver error) | `500` `relation-resolution-failed`, with a `relation` member `{path, target}` — `path` is the column (`eventos.documentos` when nested, `dd_relations` for inverse), `target` the table (`auto:<table>` for a link) |
| The request runs out of its query budget / its row or data budget / a statement hits its time limit | `429` / `413` / `504`, unchanged (on MCP the tool call fails) — see [security.md](security.md) |

A cell that is **not a relation** is not a failure and is returned as stored: a row without the column, a cell that is not a JSON array or holds no ids, a malformed locator or link, an `auto` link whose table name is not a valid identifier, an inverse `section_tipo` absent from the map.

The `500` is not cached (only a `200` carries an `ETag`), and its `detail` names only the column and table — the database error is logged for the operator, never returned. In a [batch](batch.md), only the failing sub-query answers `500`.

## Putting it together

A realistic listing query — English variants of interviews coded `OH-*`, newest first, three columns, first page of ten, with the total:

```bash
curl "http://localhost:3100/publication/server_api/v2/dedalo_web/tables/interview/records?\
filter%5Bcode%5D%5Blike%5D=OH-%25&\
lang=lg-eng&\
sort=-section_id&\
fields=section_id,code,title&\
limit=10&\
count=true"
```

```json
{
  "data": [
    { "section_id": 142, "code": "OH-142", "title": "Interview with María", "lang": "lg-eng" }
  ],
  "pagination": { "limit": 10, "offset": 0, "total": 142 }
}
```

The same filter/pagination knobs are available in a [batch](endpoints.md#post-batch) request via `params` (array values become repeated keys, so bracketed filters work). Error shapes (`400` validation, `404`, `429`, …) and caching headers are documented in [HTTP semantics](http_semantics.md).

## Related

- [Endpoints](endpoints.md) — the full route catalogue, single-record / search / fragment endpoints and batch.
- [HTTP semantics](http_semantics.md) — envelopes, Problem Details errors, caching, rate limiting and security.
- [Publication API v2](../index.md) — version landing page.
- [Publication API overview](../publication_api.md) — diffusion context and the legacy v1 API.
