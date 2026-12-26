# Dédalo Publication API v2

Read-only REST API for accessing published cultural heritage data from Dédalo. Built with TypeScript and Bun.

**This API is completely isolated from the Dédalo engine.** It reads the MariaDB database(s) produced
by the diffusion process and nothing else — it imports no engine code, holds no credentials to the
work database, and can run on a different machine entirely (typically the web server's, next to the
published data). Talking to MariaDB uses Bun's native `Bun.sql` (`mariadb` adapter): no third-party
database client is installed.

## Features

- **Resource-oriented REST**: databases, tables and records are addressable URLs
- **Multi-database**: one server exposes every configured public database
- **OpenAPI 3.1** spec with interactive documentation (Swagger UI + Scalar, offline)
- **Standard HTTP semantics**: RFC 9457 Problem Details errors, RFC 8288 `Link` pagination headers, `ETag`/`304` caching
- **Search**: filtering DSL, MariaDB fulltext, text fragments, audiovisual fragments
- **MCP integration** for AI agents
- **Secure by design**: read-only, parameterized queries, rate limiting, bounded fragment extraction, request timeouts

## Quick Start

### Prerequisites

- [Bun](https://bun.sh/) 1.4.5 or later (the version the service is tested with)
- MariaDB 11+ with published data (created by the Dédalo diffusion process)

### Installation

```bash
cd publication/server_api/v2
bun install
cp .env.example .env
```

Edit `.env`:

```env
# Databases (comma-separated allowlist of public databases)
# Transport: set DB_SOCKET for a unix socket, otherwise DB_HOST:DB_PORT is used.
DB_SOCKET=
DB_HOST=localhost
DB_PORT=3306
DB_USER=readonly_user
DB_PASSWORD=your_password
DB_NAMES=dedalo_web

# Server
DEPLOYMENT_MODE=apache  # apache | nginx | standalone
PORT=3100
HOST=127.0.0.1
# UNIX_SOCKET=/run/v2.sock  # listen on a unix socket instead of HOST:PORT (behind a proxy only)
BASE_PATH=/publication/server_api/v2

# Security (optional)
API_KEYS=  # Leave empty for open access, or set comma-separated keys
RESTRICTED_TERMS=  # term_ids (ts1_23,ts1_45) whose passages are never served; empty = off
RATE_LIMIT_RPM=100
# An IPv6 client is its /64 network (one bucket per network, not per address).
RATE_LIMIT_IPV6_PREFIX=64
# Most clients metered at once; beyond it, newcomers share one overflow bucket.
RATE_LIMIT_MAX_BUCKETS=100000

# Caching / timeouts
CACHE_MAX_AGE=60
REQUEST_TIMEOUT_MS=10000
DB_STATEMENT_TIMEOUT_MS=10000
```

### Run

```bash
bun run dev    # development (hot reload)
bun run start  # production
```

The API is served at `http://127.0.0.1:3100/publication/server_api/v2/`.

## API Overview

```
GET  /                                          API index (links)
GET  /databases                                 list public databases
GET  /{db}/tables                               list tables
GET  /{db}/tables/{table}                       table schema (columns, types, row count)
GET  /{db}/tables/{table}/records               list records (filter/sort/paginate)
GET  /{db}/tables/{table}/records/{id}          single record (language variants)
GET  /{db}/tables/{table}/search?q=...          fulltext search
GET  /{db}/tables/{table}/records/{id}/fragments     text fragments
GET  /{db}/tables/{table}/records/{id}/av-fragments  audiovisual fragments
GET  /{db}/av-indexation-fragment               locator → AV fragment
POST /batch                                     multiple GET queries in one request
GET  /health                                    health check (all databases)
GET  /docs                                      interactive documentation
GET  /openapi.yaml                              OpenAPI 3.1 spec
POST /mcp                                       Model Context Protocol endpoint
```

The full contract (parameters, schemas, examples) lives in the OpenAPI spec: visit `{BASE_PATH}/docs` for Swagger UI / Scalar, both served locally without CDN dependencies. The docs pages call no third party: the renderers' own network defaults (Swagger's validator badge, Scalar's hosted fonts, telemetry, agent and hosted client) are switched off, and every answer under `/docs` carries a `Content-Security-Policy` that admits this origin only (`tests/docs-no-third-party.test.ts`).

## Usage Examples

### Discover databases and tables

```bash
curl http://localhost:3100/publication/server_api/v2/databases
curl http://localhost:3100/publication/server_api/v2/dedalo_web/tables
curl http://localhost:3100/publication/server_api/v2/dedalo_web/tables/interview
```

### List and filter records

Filters use bracketed parameters `filter[field][operator]=value` (operator defaults to `eq`); repeated filters are ANDed. Operators: `eq, ne, gt, gte, lt, lte, like, in, not_in, is_null, is_not_null` (`in`/`not_in` take pipe-separated values). Sorting: `sort=title,-section_id` (`-` = descending).

```bash
# Filter + sort + field selection
curl "http://localhost:3100/publication/server_api/v2/dedalo_web/tables/interview/records?filter%5Bcode%5D%5Blike%5D=OH-%25&sort=-section_id&fields=section_id,code,title&limit=10"

# Range query (dated from 1936 to the end of 1939), with total count
curl "http://localhost:3100/publication/server_api/v2/dedalo_web/tables/interview/records?filter%5Bdate%5D%5Bgte%5D=1936&filter%5Bdate%5D%5Blte%5D=1939&count=true"
```

**Response** (`Link` header carries `rel="next"` / `rel="prev"`):

```json
{
  "data": [
    { "section_id": 142, "lang": "lg-eng", "code": "OH-142", "title": "..." }
  ],
  "pagination": { "limit": 10, "offset": 0, "total": 142 }
}
```

`pagination.total` is only computed when `count=true`. Use `limit=0&count=true` for a count-only request.

### Get a single record

Records are identified by `section_id`; multilingual values are one row per language. Without `lang` all variants are returned.

```bash
curl "http://localhost:3100/publication/server_api/v2/dedalo_web/tables/interview/records/1"
curl "http://localhost:3100/publication/server_api/v2/dedalo_web/tables/interview/records/1?lang=lg-eng"
```

```json
{
  "data": [
    { "section_id": 1, "lang": "lg-eng", "code": "OH-001", "title": "Interview with María" },
    { "section_id": 1, "lang": "lg-spa", "code": "OH-001", "title": "Entrevista con María" }
  ],
  "meta": { "section_id": 1, "languages": ["lg-eng", "lg-spa"] }
}
```

A missing record returns `404` with an `application/problem+json` body.

### Fulltext search

```bash
curl "http://localhost:3100/publication/server_api/v2/dedalo_web/tables/interview/search?q=guerra+civil&limit=20"
```

Each row includes a `relevance` score and highlighted `fragments`.

### Text and audiovisual fragments

```bash
# Excerpts with page references from large texts
curl "http://localhost:3100/publication/server_api/v2/dedalo_web/tables/publications/records/123/fragments?terms=economia&max_occurrences=3"

# Interview excerpts with video timecodes and media URLs
curl "http://localhost:3100/publication/server_api/v2/dedalo_web/tables/interview/records/46/av-fragments?terms=guerra&max_characters=500"

# Resolve a thesaurus indexation locator
curl "http://localhost:3100/publication/server_api/v2/dedalo_web/av-indexation-fragment?section_id=1&tag_id=1&tc_in=120&tc_out=180"
```

### Relation resolution

`resolve_relations` replaces JSON arrays of section_ids with the full target rows; `resolve_inverse_relations` resolves the `dd_relations` column. A request `lang` also narrows every resolved row (nested levels included) to that language variant; without `lang` all variants come back. Resolved rows keep the stored order of the relation (a repeated id once, at its first position). Failures are loud or dropped, never a raw cell under a 200: an unknown target table you named is a `400`, an unpublished table the data names (or a missing row) is dropped, and a read that fails is a `500` `relation-resolution-failed` ([querying.md](../../../docs/diffusion/publication_api/v2/querying.md#when-resolution-fails)):

```bash
curl "http://localhost:3100/publication/server_api/v2/dedalo_web/tables/interview/records?resolve_relations=%7B%22image%22%3A%22image%22%7D"
curl "http://localhost:3100/publication/server_api/v2/dedalo_web/tables/interview/records?resolve_inverse_relations=true"
```

### Batch queries

Run up to 20 GET queries in one request, at most two at a time and under its one deadline. Each query names a `path` (no query string) and optional `params`; array values become repeated keys so bracketed filters work:

```bash
curl -X POST http://localhost:3100/publication/server_api/v2/batch \
  -H "Content-Type: application/json" \
  -d '{
    "queries": [
      { "id": "interviews", "path": "/dedalo_web/tables/interview/records",
        "params": { "filter[code][like]": "OH-%", "sort": "-section_id", "limit": 5 } },
      { "id": "tables", "path": "/dedalo_web/tables" }
    ]
  }'
```

Each result carries its own HTTP status with either `data` or a `problem` (RFC 9457 body), so one failing query never breaks the batch.

## HTTP Standards

### Errors — RFC 9457 Problem Details

All errors are `application/problem+json`:

```json
{
  "type": "https://dedalo.dev/api/problems/validation-error",
  "title": "Validation Error",
  "status": 400,
  "detail": "Invalid filter operator: \"lke\". Valid: eq, ne, gt, gte, lt, lte, like, in, not_in, is_null, is_not_null",
  "instance": "/publication/server_api/v2/dedalo_web/tables/interview/records?filter[code][lke]=OH-%",
  "errors": [{ "pointer": "limit", "message": "Too big: expected number to be <=1000" }]
}
```

Statuses: `400` validation, `401` missing/invalid API key, `404` unknown database/table/record/route, `405` wrong method (with `Allow` header), `413` request body over `MAX_BODY_SIZE`, or response too large (the request's row or data budget, `response-too-large`), `422` fulltext not configured on the table, `429` rate limited or request statement budget exceeded, `500` internal (`relation-resolution-failed` included), `501` AV not configured on the database, `503` restricted passages not read yet (with `Retry-After`), `504` request timeout.

### Caching — ETag / 304

Every cacheable response includes `Cache-Control: public, max-age=N` (configurable via `CACHE_MAX_AGE`, `0` → `no-cache`) and a weak `ETag`. With `API_KEYS` set the directive is `private, max-age=N` (`private, no-cache` at `0`) and `Vary` adds `X-API-Key`, so a CDN or proxy cache never hands a keyed answer to another client:

```bash
curl -sI .../dedalo_web/tables | grep -i etag        # ETag: W/"a1b2c3"
curl -s -H 'If-None-Match: W/"a1b2c3"' .../dedalo_web/tables  # → 304 Not Modified
```

### Pagination — Link headers

```
Link: </publication/server_api/v2/dedalo_web/tables/interview/records?offset=100&limit=100>; rel="next"
```

`offset` stops at 100000 and no `next` is given past it; walk a longer list by range
(`sort=section_id&lang=<code>&filter[section_id][gt]=<last id>`).

### Response timing

Every response carries the total server processing time in the `X-Response-Time` header (e.g. `X-Response-Time: 4.21ms`), except while `RESTRICTED_TERMS` is set: it would tell what a question about a hidden word cost. The body is never rewritten to carry it: since 2026-11-30 there is no `meta.response_time_ms` (it cost the whole body three extra copies per response — WC-2026-11-30-publication-api-v2-timing-header).

## MCP Integration

The API includes a Model Context Protocol server for AI agents at `{BASE_PATH}/mcp`.

| Tool | Description |
|------|-------------|
| `list_databases` | List public databases |
| `get_schema` | Introspect tables and columns |
| `search_records` | Query records (structured `filters` array, `sort`) |
| `get_record` | Get a record by section_id with language variants |
| `count_records` | Count matching records (filters or fulltext) |
| `fulltext_search` | Fulltext search with highlighting |
| `get_text_fragment` | Extract publication text fragments |
| `get_av_fragment` | Extract audiovisual interview fragments |
| `get_av_indexation_fragment` | Resolve indexation locator to AV fragment |

All tools accept an optional `db` (defaults to the first configured database). Filters are structured objects instead of strings:

```typescript
const result = await client.callTool({
  name: 'search_records',
  arguments: {
    db: 'dedalo_web',
    table: 'interview',
    filters: [{ field: 'code', op: 'like', value: 'OH-%' }],
    sort: '-section_id',
    limit: 10,
  },
});
```

## Deployment Modes

### Mode A: Apache Reverse Proxy (Default)

```bash
sudo cp apache/dedalo_api.conf /etc/apache2/conf-available/
sudo a2enconf dedalo_api
sudo apachectl configtest
sudo systemctl reload apache2
bun run start
```

### Mode B: Nginx Reverse Proxy

```bash
sudo cp nginx/dedalo_api.conf /etc/nginx/dedalo_api.conf
# add `include /etc/nginx/dedalo_api.conf;` inside the site's own server { } block, then:
sudo nginx -t && sudo nginx -s reload
```

The file holds only `location` blocks: they belong in the server block that answers for the site's
name (the port 443 one with TLS), not in `conf.d/`.

Set `DEPLOYMENT_MODE=nginx` in `.env` and start the Bun service.

### Mode C: Standalone

```env
DEPLOYMENT_MODE=standalone
HOST=0.0.0.0
PORT=80
BASE_PATH=
# TRUST_PROXY may be omitted here: standalone derives it to false. Setting it to true
# refuses to boot unless TRUST_PROXY_IN_STANDALONE=true says a proxy you control is in
# front — otherwise any client forges X-Forwarded-For and gets a fresh rate-limit bucket.
```

Binding port 80 needs root, and root then runs the service's code: run it from a **root-owned** copy
of this directory (here `/opt/dedalo/publication_api_v2`, its `.env` and `node_modules/` included),
never from a tree another account can write:

```bash
sudo bun run --cwd /opt/dedalo/publication_api_v2 start
```

## Security

- **Read-only**: no write endpoint exists; use a read-only DB user
- **SQL injection**: every value is a bound parameter; identifiers are validated against `^[A-Za-z_][A-Za-z0-9_]*$`
- **DoS bounds**: max 1000 rows per page, at most 10 resolved columns (the levels of a dotted path included), relation expansion capped at depth 3 × 50 rows per cell, at most 500 database statements per request (`MAX_QUERIES_PER_REQUEST`, `429` past that), at most 20,000 rows and ~32 MB of data read per request (`MAX_ROWS_PER_REQUEST`, `MAX_RESULT_BYTES_PER_REQUEST`; a read that would cross either is refused BEFORE it is sent, `413`), one MCP `POST` charged one rate-limit token per JSON-RPC message and run under the same budgets and deadline, fragment extraction capped (10 terms, 64 chars/term, 1,000,000 characters of a text and 2,000,000 of a request searched), filters, lists, patterns and sort fields bounded ([the full table](../../../docs/diffusion/publication_api/v2/security.md#denial-of-service-bounds)), request-level timeout (`REQUEST_TIMEOUT_MS`) plus a per-statement limit MariaDB enforces (`DB_STATEMENT_TIMEOUT_MS`), so a slow statement is killed and its connection released — not merely abandoned. **Every bound is declared once** — the parameter bounds in `src/validators.ts`, parsed by BOTH doors (REST and MCP) and clamped again at the SQL boundary; the per-request bounds in `src/constants.ts`, charged at the one database door (`src/db/pool.ts`) — so no caller and no future entry layer can skip one. Over a parameter bound is a `400`, never a silent clamp
- **Rate limiting**: token bucket per client (`RATE_LIMIT_RPM`, default 100/min) → `429`. A client is an IPv4 address or an IPv6 `/64` network (`RATE_LIMIT_IPV6_PREFIX`), canonicalized (`::ffff:a.b.c.d` = the IPv4 client); at most `RATE_LIMIT_MAX_BUCKETS` buckets (default 100000) are held, beyond which newcomers share one overflow bucket. A `POST /batch` costs one token **per sub-query**, so batching saves round trips without multiplying the quota. The client IP comes from `X-Forwarded-For` only when a proxy is declared (`TRUST_PROXY`, which defaults to the deployment mode: on for apache/nginx, off for standalone), and from the connection's peer address otherwise. Behind a proxy the header is read from the RIGHT — both shipped configs APPEND, so the trustworthy entry is the one your proxy wrote, at `length - TRUSTED_PROXY_HOPS` (default 1) — so a spoofed or rotating `X-Forwarded-For` cannot buy a fresh bucket in either mode
- **Optional API key**: set `API_KEYS=key1,key2` to require `X-API-Key` (timing-safe comparison); empty = open access
- **Restricted passages**: `RESTRICTED_TERMS=ts1_23,ts1_45` blanks every transcription passage indexed with those terms, in every answer (REST, batch, MCP), and leaves the records that hold one out of text searches, filters and counts. It replaces v1's `TERM_ID_RESTRICTED` / `AR_RESTRICTED_TERMS`. It does not cover the media files, v1's subtitles or a copy of the text without index marks ([the full list](../../../docs/diffusion/publication_api/v2/security.md#restricted-passages)). The one door is `dbExecute` in `src/db/pool.ts`, over `src/restricted/`
- **CORS**: configurable via `CORS_ORIGIN`; `*` also admits keyed requests from any site

## Performance

- Connection pool per database (`DB_POOL_MAX` each; worst case = databases × pool size)
- Schema introspection cached 30 s; COUNT queries only run when `count=true`
- HTTP caching (`ETag`/`304`) lets clients and proxies skip transfers entirely
- Gzip compression for responses ≥ 1 KB

## Development

### Project Structure

```
publication/server_api/v2/
├── src/
│   ├── index.ts              # Entry point: listen, signals, shutdown
│   ├── app.ts                # The middleware chain around the router
│   ├── config.ts             # Env config (Zod-validated)
│   ├── router.ts             # Path-parameter router + batch dispatch
│   ├── routes/               # One handler per resource
│   ├── services/             # records, search, schema, resolve, batch, av-indexation
│   ├── db/                   # Pools (per database), query builder, TTL cache
│   ├── restricted/           # RESTRICTED_TERMS: which passages, their blanking, the withheld records
│   ├── security/             # API key auth, CORS, rate limiting
│   ├── middleware/           # errors (problem+json), http-cache, timeout, compress, logging
│   ├── utils/                # filter/sort parsing, fragments, Link headers
│   ├── mcp/                  # MCP server + tools
│   └── docs/                 # OpenAPI 3.1 spec
├── apache/  nginx/           # Deployment configs
└── tests/                    # bun:test suite
```

### Commands

```bash
bun run dev        # development
bun run typecheck  # tsc --noEmit
bun test           # tests (80% coverage threshold)
bun run start      # production
```

### Adding New Endpoints

1. Create service in `src/services/`
2. Create route handler in `src/routes/`
3. Register the route pattern in `src/router.ts`
4. List the route (or the MCP tool) in `tests/restricted-passages.test.ts`: a request that must not show a restricted passage, or why it carries no text. A condition or an order over a published column asks `hiddenCells` first (`src/db/query-builder.ts`)
5. Update OpenAPI spec in `src/docs/openapi.yaml`
6. Add tests in `tests/`

## Migration from v1 (PHP)

| v1 Endpoint | v2 Equivalent |
|-------------|---------------|
| `tables_info`, `publication_schema`, `table_thesaurus` | `GET /{db}/tables`, `GET /{db}/tables/{table}` |
| `records` | `GET /{db}/tables/{table}/records` |
| `free_search`, `global_search` | `GET /{db}/tables/{table}/search?q=` |
| `text_fragment` | `GET /{db}/tables/{table}/records/{id}/fragments` |
| `fragment_from_index_locator` | `GET /{db}/av-indexation-fragment` |
| All `thesaurus_*` | `GET /{db}/tables/ts_*/records` |
| `combi` | `POST /batch` |

### Breaking changes vs. the previous v2 draft

- `GET /search?mode=...` and `GET /schema` were replaced by the resource routes above
- Filter DSL `field:op:value` → bracketed params `filter[field][op]=value`; `order=field:dir` → `sort=field,-field`
- Response envelope is `{ data, pagination }`; errors are `application/problem+json`
- `DB_NAME` env var → `DB_NAMES` (comma-separated)
- Batch queries use `path` + `params` instead of `endpoint` enums
- MCP tools take a `db` argument and structured `filters` (saved prompts using the old string DSL must be updated)

## Troubleshooting

**`connect ECONNREFUSED 127.0.0.1:3306`** — check MariaDB is running and `.env` credentials.

**`404 Unknown database`** — the `{db}` path segment must be listed in `DB_NAMES`.

**`429 Too Many Requests`** — wait, or raise `RATE_LIMIT_RPM`.

**MCP connection failed** — ensure `MCP_ENABLED=true` and the endpoint is reachable.

## License

AGPL-3.0-only

## Support

- Documentation: `/docs` endpoint
- Issues: https://github.com/your-org/dedalo/issues
- Email: support@dedalo.dev
