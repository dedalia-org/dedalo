# HTTP semantics

How the Publication API v2 speaks HTTP: RFC 9457 error bodies, status codes, conditional caching, RFC 8288 pagination links, response timing, and gzip compression.

The API follows standard HTTP conventions so that ordinary clients, browsers, and caching proxies work without special handling. These behaviours are applied by a middleware chain that wraps every route handler — the handlers themselves return bare envelopes, and the middleware adds the headers, timing, ETag, and compression described below.

!!! info "Where these behaviours live"
    Errors come from `src/middleware/error-handler.ts` + `src/errors.ts` + `src/utils/response.ts`; caching from `src/middleware/http-cache.ts`; pagination links from `src/utils/links.ts`; timing from `src/middleware/timing.ts`; compression from `src/middleware/compress.ts`. Every example below is taken verbatim from those sources and from `src/docs/openapi.yaml`.

## Errors — RFC 9457 Problem Details

Every error response uses the `application/problem+json` media type and the [RFC 9457](https://www.rfc-editor.org/rfc/rfc9457) Problem Details shape. The body always carries five members:

| Member | Type | Description |
|--------|------|-------------|
| `type` | URI | Stable problem identifier under `https://dedalo.dev/api/problems/`. |
| `title` | string | Short, human-readable summary of the problem class. |
| `status` | integer | HTTP status code, repeated in the body. |
| `detail` | string | Explanation specific to this occurrence. |
| `instance` | string | The public path (`BASE_PATH` + route) + query string of the request that produced the error — the same whether or not the proxy in front stripped the prefix. |

Validation errors add one extension member:

| Member | Type | Description |
|--------|------|-------------|
| `errors` | array | Per-field issues, each `{ "pointer": "...", "message": "..." }`. Present on `400` validation errors only. |

A malformed filter operator, for example, returns:

```json
{
  "type": "https://dedalo.dev/api/problems/validation-error",
  "title": "Validation Error",
  "status": 400,
  "detail": "Invalid filter operator: \"lke\". Valid: eq, ne, gt, gte, lt, lte, like, in, not_in, is_null, is_not_null",
  "instance": "/publication/server_api/v2/dedalo_web/tables/interview/records?filter%5Bcode%5D%5Blke%5D=OH-%25"
}
```

A request that fails Zod schema validation collects every issue into the `errors` array:

```json
{
  "type": "https://dedalo.dev/api/problems/validation-error",
  "title": "Validation Error",
  "status": 400,
  "detail": "One or more request parameters are invalid",
  "instance": "/publication/server_api/v2/dedalo_web/tables/interview/records?limit=5000",
  "errors": [
    { "pointer": "limit", "message": "Too big: expected number to be <=1000" }
  ]
}
```

The `pointer` is the dotted Zod path of the offending field (for example `limit`, `lang`, or `queries.0.id`), and `message` is the validator's message. Branch on `status`, `type` and `pointer`; the wording of `detail` and `message` may change.

### Status code table

Each problem `type` maps to a fixed status and title:

| Status | `type` (suffix of `…/problems/`) | `title` | When |
|--------|----------------------------------|---------|------|
| `400` | `validation-error` | Validation Error | Invalid query/body parameters: bad operator, unknown column in `fields`/`filter`/`sort` (carries `unknown_columns` and `valid_columns`, see [querying.md](querying.md#unknown-columns)), out-of-range `limit`, a filter value its column's type cannot hold, a request past a [filter or sort bound](querying.md#filter-and-sort-bounds), malformed `resolve_relations` JSON, a resolve target table that does not exist, an unknown search/fragments `column` or an omitted one on a table with several FULLTEXT columns (both carry `fulltext_columns`), etc. |
| `401` | `unauthorized` | Unauthorized | Missing or invalid `X-API-Key` — only when `API_KEYS` is configured. |
| `404` | `not-found` | Not Found | Unknown database, table, record, or route. |
| `405` | `method-not-allowed` | Method Not Allowed | Wrong HTTP method for an existing path. Includes an `Allow` header. |
| `429` | `rate-limit-exceeded` | Too Many Requests | Per-IP rate limit exceeded. |
| `429` | `request-budget-exceeded` | Request Budget Exceeded | One request asked for more database statements than its budget allows (page size × resolve keys × related rows × depth). See the DoS bounds in [security.md](security.md). |
| `413` | `response-too-large` | Response Too Large | One request read more rows or data than one response may carry (20,000 rows / ~32 MB, a `/batch` envelope and an MCP `POST` sharing one allowance). Refused before the body is built; ask with `fields`, a smaller `limit` or fewer resolve keys. See [security.md](security.md). |
| `413` | `request-too-large` | Request Too Large | The body of a `POST` (`/batch`, MCP) is larger than `MAX_BODY_SIZE` (64 KB by default). Send fewer queries. |
| `422` | `fulltext-not-configured` | Fulltext Not Configured | Search or text fragments named no `column` and the table has none to default to (no single-column FULLTEXT index). Carries a `table` member. See [search_and_fragments.md](search_and_fragments.md#which-column). |
| `500` | `internal-error` | Internal Server Error | Unexpected server-side failure. |
| `501` | `av-not-configured` | AV Not Configured | An AV endpoint (`av-fragments`, `av-indexation-fragment`) on a database without the audiovisual table or its transcription column (`AV_MEDIA_TABLE`, `AV_TRANSCRIPTION_COLUMN`). Carries `media_table` and `transcription_column`. See [search_and_fragments.md](search_and_fragments.md#audiovisual-fragments). |
| `500` | `relation-resolution-failed` | Relation Resolution Failed | A `resolve_relations` / `resolve_inverse_relations` read failed on an existing table. Carries a `relation` member `{path, target}`; `detail` is `Could not resolve "<path>" → "<target>"`, the database error is logged, never returned. The request fails rather than answering with the cell unresolved. See [querying.md](querying.md#when-resolution-fails). |
| `503` | `restricted-records-not-ready` | Restricted Records Not Ready | Only with [`RESTRICTED_TERMS`](security.md#restricted-passages): the records of a table with restricted passages are still being read, so a question about their text has no answer yet. Carries a `table` member and a `Retry-After` header; ask again. |
| `504` | `timeout` | Gateway Timeout | Request exceeded `REQUEST_TIMEOUT_MS`, or a database statement exceeded its time limit (`DB_STATEMENT_TIMEOUT_MS`). |

!!! note "401 only when keys are configured"
    Authentication is optional. When `API_KEYS` is empty the API is open and never returns `401`. When keys are set, a missing key yields `detail: "Missing API key. Provide X-API-Key header."` and a wrong key yields `detail: "Invalid API key"`.

A `404` for a missing record looks like:

```json
{
  "type": "https://dedalo.dev/api/problems/not-found",
  "title": "Not Found",
  "status": 404,
  "detail": "Record not found: interview/9999",
  "instance": "/publication/server_api/v2/dedalo_web/tables/interview/records/9999"
}
```

A `500` never leaks internals in production — `detail` is the constant `"An unexpected error occurred"` unless the server runs in development mode:

```json
{
  "type": "https://dedalo.dev/api/problems/internal-error",
  "title": "Internal Server Error",
  "status": 500,
  "detail": "An unexpected error occurred",
  "instance": "/publication/server_api/v2/dedalo_web/tables/interview/records"
}
```

### 405 Method Not Allowed and the `Allow` header

When a path exists but the method does not, the response is `405` with an `Allow` header listing the permitted methods, sorted alphabetically. The same list appears in `detail`:

```bash
curl -s -i -X POST "http://localhost:3100/publication/server_api/v2/dedalo_web/tables"
```

```text
HTTP/1.1 405 Method Not Allowed
Allow: GET, HEAD
Content-Type: application/problem+json
```

```json
{
  "type": "https://dedalo.dev/api/problems/method-not-allowed",
  "title": "Method Not Allowed",
  "status": 405,
  "detail": "Method POST is not allowed for this resource. Allowed: GET, HEAD",
  "instance": "/publication/server_api/v2/dedalo_web/tables"
}
```

Every `GET` route also answers `HEAD`: the same status and headers, with no body.

If no route matches the path at all, the API raises `404 Not Found` (`Route not found: <pathname>`) instead of `405`.

!!! warning "Rate-limit and auth responses carry no advisory headers"
    The `429` and `401` responses are plain Problem Details bodies. This API does **not** emit `Retry-After`, `X-RateLimit-*`, or `WWW-Authenticate` headers — only `405` adds a header (`Allow`). Clients should back off on `429` using their own policy (the default budget is `RATE_LIMIT_RPM`, 100 requests per minute per IP).

## Caching — `Cache-Control`, weak `ETag`, and `304`

Every cacheable response — a `GET` returning `200` with a JSON, YAML, or HTML body — receives three headers: `Cache-Control`, a weak `ETag`, and `Vary: Accept-Encoding` (plus `X-API-Key` when keys are configured, see below). The `/health` and MCP endpoints are explicitly excluded and never cached.

```bash
curl -s -i "http://localhost:3100/publication/server_api/v2/dedalo_web/tables" | grep -iE '^(cache-control|etag|vary):'
```

```text
Cache-Control: public, max-age=60
ETag: W/"a1b2c3d4e5f6"
Vary: Accept-Encoding
```

`Cache-Control` is driven by `CACHE_MAX_AGE` (default `60` seconds). Setting it to `0` switches the directive to `no-cache`:

| `CACHE_MAX_AGE` | `Cache-Control` (open API) | `Cache-Control` (`API_KEYS` set) |
|-----------------|----------------------------|----------------------------------|
| `> 0` | `public, max-age=<CACHE_MAX_AGE>` | `private, max-age=<CACHE_MAX_AGE>` |
| `0` | `no-cache` | `private, no-cache` |

When `API_KEYS` is set, a response belongs to the client that presented the key, not to the public. A CDN or a reverse-proxy cache treats `X-API-Key` as an ordinary header, not as `Authorization`, so `public` would let it hand a keyed answer to a client without a key. A keyed deployment therefore answers `private`: only the client's own cache may store the response, and `ETag` revalidation keeps working. `Vary` also names the key, `Vary: Accept-Encoding, X-API-Key`, so a cache never reuses the answer to one key for a request with another key, or with none.

The `ETag` is **weak** (`W/"…"`), a hash of the response body. It is weak by design because the outer compression layer changes the exact bytes per content-encoding while the resource stays semantically identical.

### Conditional requests

Send the ETag back in `If-None-Match` to revalidate. When it still matches, the server returns `304 Not Modified` with no body:

```bash
# 1. First request — capture the ETag
curl -s -i "http://localhost:3100/publication/server_api/v2/dedalo_web/tables" | grep -i '^etag:'
# ETag: W/"a1b2c3d4e5f6"

# 2. Revalidate — server confirms nothing changed
curl -s -i -H 'If-None-Match: W/"a1b2c3d4e5f6"' \
  "http://localhost:3100/publication/server_api/v2/dedalo_web/tables"
```

```text
HTTP/1.1 304 Not Modified
ETag: W/"a1b2c3d4e5f6"
Cache-Control: public, max-age=60
Vary: Accept-Encoding
```

Matching is tolerant: the `W/` prefix is ignored on both sides, a comma-separated list of tags is accepted, and `If-None-Match: *` always matches.

## Pagination — RFC 8288 `Link` header

List and search responses paginate by `offset`/`limit` (see [querying.md](querying.md)). When more pages are reachable, the response adds an [RFC 8288](https://www.rfc-editor.org/rfc/rfc8288) `Link` header with `rel="next"` and/or `rel="prev"` URLs. The links carry the public path (`BASE_PATH` + route — present even when the reverse proxy strips the prefix before forwarding, as the shipped Apache and nginx samples do), the original query string (filters, sort) and `limit`, advancing only `offset`.

```bash
curl -s -i "http://localhost:3100/publication/server_api/v2/dedalo_web/tables/interview/records?limit=100&offset=100" \
  | grep -i '^link:'
```

```text
Link: </publication/server_api/v2/dedalo_web/tables/interview/records?limit=100&offset=200>; rel="next", </publication/server_api/v2/dedalo_web/tables/interview/records?limit=100&offset=0>; rel="prev"
```

Link presence rules:

- **`rel="next"`** — included when there is another page. With `count=true` the server knows the total and emits `next` while `offset + limit < total`; without a count it emits `next` whenever the returned row count equals `limit` (a full page, so more may exist). Never past the `offset` maximum (100000): see [querying.md](querying.md#pagination) for longer lists.
- **`rel="prev"`** — included whenever `offset > 0`; the previous `offset` is clamped at `0`.
- **No header** — when `limit <= 0` (for example a count-only `limit=0` request), or when neither a next nor a previous page applies.

!!! tip "Pair with `count=true` for exact navigation"
    Without `count=true` the `next` link is best-effort: a final page that happens to contain exactly `limit` rows still advertises a `next` link that resolves to an empty page. Request `count=true` when you need `pagination.total` and precise end-of-list detection.

## Response timing — `X-Response-Time`

Every response reports the total server processing time, in milliseconds rounded to two decimals, in the `X-Response-Time` header. The header is not sent while [`RESTRICTED_TERMS`](security.md#restricted-passages) is set.

```bash
curl -s -i "http://localhost:3100/publication/server_api/v2/dedalo_web/tables/interview/records?limit=2" \
  | grep -i '^x-response-time:'
```

```text
X-Response-Time: 4.21ms
```

The body is never rewritten to carry it. Until 2026-11-30 the same value was also merged into JSON success bodies as `meta.response_time_ms`; that meant reading, parsing and re-serialising every JSON body once more only to add one number, which for a large page was hundreds of megabytes of extra copies. The header carries the same number, and what the handler serialised is now exactly what the client receives. A client that read `meta.response_time_ms` reads the header instead.

## Compression — gzip for bodies ≥ 1 KB

JSON and `text/*` responses are gzip-compressed when the client advertises support and the body is at least 1 KB (1024 bytes). Smaller bodies are sent uncompressed to avoid spending CPU on payloads where compression would not help.

```bash
curl -s -i --compressed \
  "http://localhost:3100/publication/server_api/v2/dedalo_web/tables/interview/records?limit=100" \
  | grep -iE '^(content-encoding|vary):'
```

```text
Content-Encoding: gzip
Vary: Accept-Encoding
```

Behaviour:

- Triggered only when the request's `Accept-Encoding` includes `gzip` (omit it, e.g. plain `curl` without `--compressed`, and the response stays uncompressed).
- Applies to `application/json` and `text/*` content types; other types pass through untouched.
- Bodies under 1024 bytes are returned as-is — no `Content-Encoding` header.
- An answer that is ready when the request deadline passes is sent as it is, uncompressed, instead of being lost to a `504`.
- `204 No Content` and `304 Not Modified` responses (which have no body) are never compressed.
- A `Vary: Accept-Encoding` header is set so shared caches keep gzip and identity variants separate.

## Related

- [Endpoints](endpoints.md) — the full route map and response envelopes.
- [Querying records](querying.md) — filters, sort, field selection, pagination, and relation resolution.
- [Publication API v2](../index.md) — version landing page and configuration.
