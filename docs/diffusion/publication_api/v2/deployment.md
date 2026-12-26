# Deployment &amp; Configuration

How to configure, deploy and tune the Dédalo Publication API v2 — the read-only TypeScript/Bun service in front of the published MariaDB databases.

The API is configured entirely through environment variables (loaded from a `.env` file in the service directory), validated at startup by a Zod schema in `src/config.ts`. If any value fails validation the process logs the offending fields and exits with a non-zero status, so a misconfigured deployment fails fast rather than starting in a bad state.

```bash
cd publication/server_api/v2
bun install
cp .env.example .env
# edit .env, then:
bun run start
```

The startup banner prints the bound address, the active deployment mode and the docs URL:

```text
Dédalo Publication API v2 running at http://127.0.0.1:3100/publication/server_api/v2
Deployment mode: apache
Documentation: http://127.0.0.1:3100/publication/server_api/v2/docs
```

!!! info "Prerequisites"
    - [Bun](https://bun.sh/) 1.4.5 or later (the version the service is tested with)
    - MariaDB 11+ holding published data (created by the Dédalo diffusion process)
    - A **read-only** MariaDB user. The API never writes; granting only `SELECT` is the simplest way to enforce that at the database layer.

## Environment reference

Every variable below is read by `src/config.ts`. The **Default** column is the value applied when the variable is absent or empty (blank) — for every variable, numbers included: `REQUEST_TIMEOUT_MS=` is `10000`, not `0`. Two keep their empty value because it has a meaning of its own: `BASE_PATH=` serves the API from the root, and `DB_NAMES=` (an empty allowlist) aborts startup. Numbers are coerced and booleans are PARSED from the usual spellings (`true/1/yes/on`, `false/0/no/off`), so `TRUST_PROXY=false`, `PORT=3100` etc. are written as plain strings in `.env`; a boolean that reads as neither aborts startup rather than being guessed.

### Deployment / server

| Variable | Type | Default | Description |
| --- | --- | --- | --- |
| `DEPLOYMENT_MODE` | enum | `apache` | One of `apache`, `nginx`, `standalone`. Used in logging and to signal the intended fronting layer; an invalid value aborts startup. |
| `PORT` | int | `3100` | TCP port the Bun server binds to. |
| `HOST` | string | `127.0.0.1` | Bind address. Use `127.0.0.1` behind a reverse proxy; `0.0.0.0` to expose directly. |
| `UNIX_SOCKET` | path | *(unset)* | Listen on this unix socket instead of `HOST:PORT` (an absolute path, at most 103 bytes). The socket is created with mode `0660`, and a stale one left by a crash is replaced; a path that is not a socket, or one another process still answers on, aborts startup. Only behind a reverse proxy: `DEPLOYMENT_MODE=standalone` with a socket, or `TRUST_PROXY=false`, aborts startup, because a socket has no peer address and the caller comes only from `X-Forwarded-For`. A publication host sets it in the unit it provisions ([Publication host](../../../install/publication_host_manual.md)). |
| `BASE_PATH` | string | `/publication/server_api/v2` | Path prefix the router removes from a request that starts with it, and the prefix of every link the API emits. Set but empty, the API is served from the root (no prefix). A request without it is routed as it is, so a proxy that strips the prefix (as the Apache and nginx examples do) works with any value, and `http://127.0.0.1:<PORT>/health` always answers. |
| `TRUST_PROXY` | bool | *derived from `DEPLOYMENT_MODE`* — `true` for `apache`/`nginx`, `false` for `standalone` | When on, the client IP for rate limiting is taken from `X-Forwarded-For`, counted from the RIGHT (see `TRUSTED_PROXY_HOPS`); `X-Real-IP` is never believed, because Apache does not set it and a client-supplied one would pass straight through. Leave it unset unless your topology is not what the mode says: an internet-facing server that believes those headers has no rate limit, because every request forges its own bucket. `standalone` + `true` is refused at startup unless `TRUST_PROXY_IN_STANDALONE=true`. |
| `TRUST_PROXY_IN_STANDALONE` | bool | `false` | The explicit acknowledgement that lets `standalone` trust forwarding headers — for a standalone process that really is behind a proxy someone else operates. |
| `TRUSTED_PROXY_HOPS` | int (1–10) | `1` | How many `X-Forwarded-For` entries **your own** proxies append. Both shipped configs append rather than overwrite, so the header arrives as `<what the client typed>, <what your proxy saw>` and the caller is the entry at `length - TRUSTED_PROXY_HOPS`. `1` for a single Apache/nginx; `2` when a CDN or load balancer you also operate terminates in front of it. Over-declaring gives one more attacker-supplied entry the identity; a header shorter than the declared chain is not believed at all. An entry may carry a port (`203.0.113.7:51234`); it is ignored. |
| `NODE_ENV` | enum | `production` | One of `development`, `production`, `test`. |

### MariaDB connection

| Variable | Type | Default | Description |
| --- | --- | --- | --- |
| `DB_SOCKET` | string | _(empty)_ | Unix socket path (e.g. `/tmp/mysql.sock`). When set it takes precedence over `DB_HOST`/`DB_PORT`. |
| `DB_HOST` | string | `localhost` | MariaDB host (used when `DB_SOCKET` is empty). |
| `DB_PORT` | int | `3306` | MariaDB port. |
| `DB_USER` | string | `readonly_user` | Database user (should have only `SELECT`). |
| `DB_PASSWORD` | string | _(empty)_ | Database password. |
| `DB_NAMES` | string | `dedalo_web` | **Comma-separated allowlist** of public databases the API exposes. Every data route is scoped by a `{db}` path segment that must appear here; an unknown `{db}` returns `404`. At least one name is required — an empty list aborts startup. |
| `DB_POOL_MAX` | int | `10` | Maximum connections **per database** pool. With `RESTRICTED_TERMS`, one more per database while a table is read for its restricted passages. |

!!! note "One pool per database"
    The API opens **one connection pool per entry in `DB_NAMES`** (`src/db/pool.ts`), because a MariaDB session binds the `database` at connect time and schema queries rely on `DATABASE()`. The worst-case number of open connections is therefore `DB_NAMES.length × DB_POOL_MAX`. Size `DB_POOL_MAX` and your MariaDB `max_connections` accordingly.

!!! note "Driver"
    The API talks to MariaDB through Bun's native `Bun.sql` (`mariadb` adapter) — the same driver the Dédalo engine uses for its diffusion targets. There is no third-party database client to install. Every statement is sent with a MariaDB time limit (`max_statement_time`): the smaller of `DB_STATEMENT_TIMEOUT_MS` and what is left of the request's `REQUEST_TIMEOUT_MS`. MariaDB kills a statement that outruns it, the connection returns to the pool, and the client gets `504`.

### HTTP caching &amp; timeouts

| Variable | Type | Default | Description |
| --- | --- | --- | --- |
| `CACHE_MAX_AGE` | int (s) | `60` | `max-age` for cacheable responses. `0` emits `Cache-Control: no-cache`. Must be ≥ 0. With `API_KEYS` set the directive is `private` instead of `public`, and `Vary` adds `X-API-Key`. |
| `REQUEST_TIMEOUT_MS` | int (ms) | `10000` | Request-level timeout; a request exceeding it returns `504`, and every statement it sends is limited to the time left, so the database stops too. In a `/batch`, a query still running at the deadline is answered `504` inline and the envelope stays `200` with its finished siblings. `0` disables it. Must be ≥ 0. |
| `DB_STATEMENT_TIMEOUT_MS` | int (ms) | `10000` | Per-statement limit MariaDB enforces (`max_statement_time`); a statement running longer is killed and answers `504`. Applies under `REQUEST_TIMEOUT_MS` on every path, MCP tool calls included. `0` disables it. Must be ≥ 0. |

### Security

| Variable | Type | Default | Description |
| --- | --- | --- | --- |
| `API_KEYS` | string | _(empty)_ | Comma-separated API keys. **Empty = open access.** When set, requests must present a matching `X-API-Key` (timing-safe comparison); otherwise `401`. |
| `RESTRICTED_TERMS` | string | _(empty)_ | Comma-separated `term_id`s, for example `ts1_23,ts1_45`. The passages of a transcription indexed with one of them are blanked in every answer. **Empty = off.** Anything that is not a list of `term_id`s stops the start. Restart the service to change it. See [Restricted passages](security.md#restricted-passages). |
| `RATE_LIMIT_RPM` | int | `100` | Token-bucket requests-per-minute per client. Exceeding it returns `429`. Must be ≥ 1: there is no value that turns the limit off. A `/batch` spends one per query, so below `20` a full batch is always refused. |
| `RATE_LIMIT_IPV6_PREFIX` | int (16–128) | `64` | IPv6 network length counted as ONE client: every address in the same `/64` shares one bucket. Lower it (`56`, `48`) to group harder. IPv4 clients are one bucket per address, including when the socket reports them as `::ffff:a.b.c.d`. |
| `RATE_LIMIT_MAX_BUCKETS` | int | `100000` | Most clients metered at once (the limiter's memory bound). Beyond it, a client without a bucket takes the slot of a client that has been idle for a full minute; if there is none, it shares one overflow bucket. A client that sends at least one request per minute keeps its bucket. |
| `CORS_ORIGIN` | string | `*` | Value sent in `Access-Control-Allow-Origin`. |
| `MAX_BODY_SIZE` | int (bytes) | `65536` | Maximum body of a `POST` (`/batch`, MCP). A larger one is a `413` `request-too-large`. Must be ≥ 1. |

### Media

| Variable | Type | Default | Description |
| --- | --- | --- | --- |
| `MEDIA_BASE_URL` | string | `/dedalo/media` | Prefix for a media value stored as a bare file name (`${MEDIA_BASE_URL}/<file>?vbegin=120&vend=180`); stored paths (`/dedalo/media/…`) and URLs are returned as stored. |

### AV / indexation schema

The AV endpoints (`/{db}/av-indexation-fragment` and `/{db}/tables/{table}/records/{id}/av-fragments`)
read the shape Dédalo's oral-history diffusion publishes (the one API v1 reads): the **audiovisual**
record carries the transcription, the video path and the subtitles URL, one row per language; the
**interview** reaches its tapes and its informants through JSON relation columns (arrays of
`section_id` strings — an interview's id is not its tape's); the **informant** rows hold the names;
the thesaurus tables hold the terms that index a tag. The rest of the API is schema-agnostic; these
routes cannot be, because reading across those tables *is* the feature.

The defaults are that published shape, so a standard publication needs **no configuration here**.
A project that published under other names points these at its own tables. A database without the
audiovisual table or its transcription column answers `501` `av-not-configured`.

| Variable | Type | Default | Description |
| --- | --- | --- | --- |
| `AV_MEDIA_TABLE` | string | `audiovisual` | The audiovisual table: the record a locator names. |
| `AV_TRANSCRIPTION_COLUMN` | string | `rsc36` | Transcription column on `AV_MEDIA_TABLE`. |
| `AV_VIDEO_COLUMN` | string | `video` | Video column on `AV_MEDIA_TABLE` (a stored path is served as is; a bare file name goes under `MEDIA_BASE_URL`; the posterframe is derived from it). |
| `AV_SUBTITLES_COLUMN` | string | `subtitles` | Subtitles URL column on `AV_MEDIA_TABLE` (`subtitles_url` appends the window). |
| `AV_TABLE` | string | `interview` | The interview table. |
| `AV_INTERVIEW_MEDIA_COLUMN` | string | `audiovisual` | Relation column on `AV_TABLE` naming its tapes. |
| `AV_INTERVIEW_SPEAKER_COLUMN` | string | `informant` | Relation column on `AV_TABLE` naming its speakers. |
| `AV_SPEAKER_TABLE` | string | `informant` | Table holding the speakers (`name`, `surname`). |
| `AV_THESAURUS_TABLES` | string | *(unset)* | Comma-separated thesaurus tables searched for the terms indexing a locator. Unset: every table carrying `term_id`, `term` and `indexation` (thesaurus table names are per install). A listed table that is not published, or lacks one of those columns, is skipped and named once in the log; the others are still searched. |

!!! warning "These are SQL identifiers"
    A table name cannot be sent as a bound parameter, so these values are interpolated into the
    query. Each is therefore validated **at boot** against `^[A-Za-z_][A-Za-z0-9_]*$` — a malformed
    value aborts startup rather than reaching a statement.

### MCP (Model Context Protocol)

| Variable | Type | Default | Description |
| --- | --- | --- | --- |
| `MCP_ENABLED` | bool | `true` | Enables the MCP endpoint for AI agents. |
| | | | *Booleans accept `true/1/yes/on` and `false/0/no/off`; an unreadable value aborts startup. Before the 2026-08-26 audit they were coerced with `Boolean(<string>)`, so `MCP_ENABLED=false` was TRUE.* |
| `MCP_PATH` | string | `/mcp` | Path (under `BASE_PATH`) where the MCP endpoint is served. Starts with `/` and does not end with one; any other value stops the start with a message. |

### Logging

| Variable | Type | Default | Description |
| --- | --- | --- | --- |
| `LOG_LEVEL` | enum | `info` | One of `debug`, `info`, `warn`, `error`. |

### Example `.env`

This mirrors `publication/server_api/v2/.env.example`:

```env
# Deployment
DEPLOYMENT_MODE=apache
PORT=3100
HOST=127.0.0.1
BASE_PATH=/publication/server_api/v2
TRUST_PROXY=true
TRUST_PROXY_IN_STANDALONE=false
TRUSTED_PROXY_HOPS=1
NODE_ENV=production

# MariaDB (the diffusion-published database — always a READ-ONLY user)
# Transport: set DB_SOCKET for a unix socket; otherwise DB_HOST:DB_PORT is used.
DB_SOCKET=
DB_HOST=localhost
DB_PORT=3306
DB_USER=readonly_user
DB_PASSWORD=secret
# Comma-separated allowlist of public databases exposed by the API.
# Each database gets its own connection pool (max connections = N x DB_POOL_MAX).
DB_NAMES=dedalo_web
DB_POOL_MAX=10

# HTTP caching and timeouts
CACHE_MAX_AGE=60
# Bounds a request end to end (a slow query answers 504 rather than hanging); every
# statement the request sends is limited to what is left of it, so MariaDB stops too.
REQUEST_TIMEOUT_MS=10000
# Per-statement limit MariaDB enforces (max_statement_time), under REQUEST_TIMEOUT_MS (MCP too).
DB_STATEMENT_TIMEOUT_MS=10000

# Security
API_KEYS=
# Per-IP requests/minute. A /batch request costs one token per sub-query.
RATE_LIMIT_RPM=100
RATE_LIMIT_IPV6_PREFIX=64
RATE_LIMIT_MAX_BUCKETS=100000
CORS_ORIGIN=*
MAX_BODY_SIZE=65536
# Comma-separated term_ids whose passages are never served. Empty = off.
RESTRICTED_TERMS=

# Media
MEDIA_BASE_URL=/dedalo/media

# AV / indexation endpoints. Defaults are the shape Dédalo's oral-history diffusion
# publishes, so a standard publication needs no configuration here. Values must be
# plain SQL identifiers (validated at boot: they are interpolated into SQL, not bound).
# AV_THESAURUS_TABLES empty = every table carrying term_id, term and indexation.
AV_MEDIA_TABLE=audiovisual
AV_TRANSCRIPTION_COLUMN=rsc36
AV_VIDEO_COLUMN=video
AV_SUBTITLES_COLUMN=subtitles
AV_TABLE=interview
AV_INTERVIEW_MEDIA_COLUMN=audiovisual
AV_INTERVIEW_SPEAKER_COLUMN=informant
AV_SPEAKER_TABLE=informant
AV_THESAURUS_TABLES=

# MCP
MCP_ENABLED=true
MCP_PATH=/mcp

# Logging
LOG_LEVEL=info
```

## Deployment modes

The service is a single long-running Bun process. How it is exposed to the public is the role of `DEPLOYMENT_MODE`. The three supported topologies share the same binary and only differ in fronting layer and a handful of env values.

### Mode A — Apache reverse proxy (default)

The default. Bun binds to `127.0.0.1:3100` and Apache proxies the public path to it, terminating TLS and adding security headers. Ready-made config lives at `publication/server_api/v2/apache/dedalo_api.conf`.

```bash
# Required modules
sudo a2enmod proxy proxy_http rewrite headers

sudo cp apache/dedalo_api.conf /etc/apache2/conf-available/
sudo a2enconf dedalo_api
sudo apachectl configtest
sudo systemctl reload apache2

bun run start
```

The supplied config proxies `/publication/server_api/v2/` to `http://127.0.0.1:3100/`, sets `X-Content-Type-Options`, `X-Frame-Options`, `X-XSS-Protection` and `Referrer-Policy`, and gives the `/mcp` endpoint a long timeout (`timeout=3600` on its `ProxyPass` line; the other routes have 30 seconds) with chunked, non-buffered transfer for Server-Sent Events. The `/health` block can optionally be restricted to localhost. Keep the `/mcp` block first: Apache takes the timeout of a backend address from the first line that names it. `ProxyTimeout` cannot be used in its place, because Apache refuses it inside `<Location>`.

Relevant `.env`:

```env
DEPLOYMENT_MODE=apache
HOST=127.0.0.1
PORT=3100
BASE_PATH=/publication/server_api/v2
TRUST_PROXY=true
```

### Mode B — Nginx reverse proxy

Config at `publication/server_api/v2/nginx/dedalo_api.conf`. It holds only the `location` blocks of the API: they go **inside the `server` block that already answers for the site's name**, so the API is served on that name and with its certificate.

1. Copy the file next to the nginx configuration, not into `conf.d/` (nginx refuses a `location` outside a `server` block):

    ```bash
    sudo cp nginx/dedalo_api.conf /etc/nginx/dedalo_api.conf
    ```

2. Add this line to the site's `server { … }` block. On a site with TLS that is the block that listens on port 443:

    ```nginx
    include /etc/nginx/dedalo_api.conf;
    ```

3. Test the configuration, reload nginx and start the service:

    ```bash
    sudo nginx -t && sudo nginx -s reload

    bun run start
    ```

Relevant `.env`:

```env
DEPLOYMENT_MODE=nginx
HOST=127.0.0.1
PORT=3100
BASE_PATH=/publication/server_api/v2
TRUST_PROXY=true
```

The supplied config proxies to `http://127.0.0.1:3100/` (change it in the file if `PORT` is another), forwards `Host`, `X-Real-IP`, `X-Forwarded-For` and `X-Forwarded-Proto`, applies the same four security headers, and disables buffering plus extends `proxy_read_timeout` to `3600s` on the `/mcp` SSE block.

!!! tip "Forwarded headers and `TRUST_PROXY`"
    Both proxies send `X-Forwarded-For`, and the `apache`/`nginx` modes derive `TRUST_PROXY=true` for exactly that reason, so the rate limiter attributes requests to the real client IP rather than the proxy's. Because both **append**, the trustworthy address is the one your proxy wrote — the rightmost — which is why the caller is read at `length - TRUSTED_PROXY_HOPS` and never as the first hop. The nginx config also sends `X-Real-IP`; the API never reads it. Expose Bun directly (`standalone`) and the derivation flips to `false` by itself — you do not have to remember to write it.

### Mode C — Standalone

Bun serves the public directly, with no reverse proxy. Useful for development, containers and internal tools.

```env
DEPLOYMENT_MODE=standalone
HOST=0.0.0.0
PORT=80
BASE_PATH=
```

Binding port 80 needs root, and root then runs the service's code: run it from a **root-owned** copy of `publication/server_api/v2` (here `/opt/dedalo/publication_api_v2`, its `.env` included), never from a tree another account can write:

```bash
sudo bun run --cwd /opt/dedalo/publication_api_v2 start
```

If `sudo` answers `bun: command not found`, write the full path of a root-owned Bun in place of `bun`: `sudo` looks only in its own path.

With `BASE_PATH=` the API is served at the root (`GET /`, `GET /databases`, …). There is no trusted proxy here, so `TRUST_PROXY` derives to `false` and forwarding headers are ignored for rate limiting — nothing to set. Forcing it on (`TRUST_PROXY=true`) is refused at startup unless `TRUST_PROXY_IN_STANDALONE=true` states that a proxy you control terminates every request.

!!! warning
    In standalone mode the Bun process is internet-facing. Prefer setting `API_KEYS`, a sensible `RATE_LIMIT_RPM`, and a non-wildcard `CORS_ORIGIN`, and terminate TLS in front of it (or run behind a load balancer) for production traffic.

### The database is always a real publication

There is no bundled sample database, and that is deliberate. The API's input is **always** a database
produced by the diffusion process: its tables are keyed by a composite `PRIMARY KEY (section_id, lang)`
with no surrogate `id` column, and their columns and types come from the ontology. A hand-written
sample schema would be a second, drifting copy of something the diffusion engine already owns — it
would teach a shape that no real publication has.

To try the API, run a diffusion publication to MariaDB and point `DB_NAMES` at the resulting database
with a read-only user.

## Performance notes

The API is designed so that most repeat traffic never touches MariaDB.

- **Connection pool per database.** One pool per `DB_NAMES` entry, capped at `DB_POOL_MAX` connections each (worst case `DB_NAMES.length × DB_POOL_MAX`). Keep-alive is enabled and the pool reuses connections across requests. Pools are closed cleanly on `SIGINT`/`SIGTERM`.
- **Schema cache (30 s).** Table listings, per-table schema and the inverse-relation map are held in a TTL cache for **30 seconds** (`src/services/schema.service.ts`, `resolve.service.ts`). Introspection (`/{db}/tables`, `/{db}/tables/{table}`) therefore costs a few statements per 30 s window, not per request: two for the table list, and three for one table (its columns, an exact row count and its FULLTEXT indexes).
- **COUNT only on demand.** Record listing and search skip the extra `COUNT(*)` query unless `count=true` is passed. `pagination.total` is present only when counted; use `limit=0&count=true` for a count-only request.
- **ETag / 304.** Cacheable JSON responses carry `Cache-Control: public, max-age=N` (from `CACHE_MAX_AGE`; `0` → `no-cache`; `private` instead of `public`, plus `Vary: X-API-Key`, when `API_KEYS` is set) and a weak `ETag`. A matching `If-None-Match` short-circuits to `304 Not Modified` before compression, so unchanged data costs no body transfer.
- **Gzip ≥ 1 KB.** Responses of at least **1024 bytes** are gzip-compressed when the client sends `Accept-Encoding: gzip` (`src/middleware/compress.ts`). The ETag is computed on the uncompressed body.
- **Request and statement timeouts.** `REQUEST_TIMEOUT_MS` bounds the whole request, the wait for a free connection included, returning `504` on overrun; `DB_STATEMENT_TIMEOUT_MS` bounds each statement. Both reach MariaDB as `max_statement_time`, so a runaway statement is killed and its connection released rather than left running behind the `504`.

Verify caching from the command line:

```bash
# Weak ETag on a cacheable response
curl -sI http://localhost:3100/publication/server_api/v2/dedalo_web/tables | grep -i 'etag\|cache-control'
# ETag: W/"a1b2c3"
# Cache-Control: public, max-age=60

# Conditional request → 304 Not Modified (no body)
curl -s -o /dev/null -w '%{http_code}\n' \
  -H 'If-None-Match: W/"a1b2c3"' \
  http://localhost:3100/publication/server_api/v2/dedalo_web/tables
# 304
```

Confirm the timing header:

```bash
curl -sI "http://localhost:3100/publication/server_api/v2/dedalo_web/tables/interview/records?limit=1" | grep -i x-response-time
# X-Response-Time: 4.21ms
```

## Health checks

`GET /health` pings every configured database. It returns `200` when all are connected and `503` if any errors, and is **never cached** — suitable for load-balancer and container probes. Each database has 3 seconds to answer, or half of what `REQUEST_TIMEOUT_MS` leaves if that is less; one that hangs is reported as `error` in the `503`. With `API_KEYS` set, a probe must send `X-API-Key`; the publication host agent's own check on the unix socket [needs none](security.md#optional-api-key).

```bash
curl -s -o /dev/null -w '%{http_code}\n' http://localhost:3100/publication/server_api/v2/health
# 200  (all DBs up)  /  503 (one or more down)
```

Both the Apache and Nginx configs expose `/health` and include a commented option to restrict it to localhost.

## Run &amp; build commands

All commands run from `publication/server_api/v2/` (scripts defined in `package.json`):

| Command | What it does |
| --- | --- |
| `bun install` | Install dependencies from `bun.lock`. |
| `bun run dev` | Development server with hot reload (`bun run --watch src/index.ts`). |
| `bun run start` | Production server (`bun run src/index.ts`). |
| `bun run typecheck` | Type-check only (`bunx tsc --noEmit`). |
| `bun test` | Run the `bun:test` suite (coverage on; 80% line/function threshold configured in `bunfig.toml`). |

```bash
cd publication/server_api/v2
bun install
bun run typecheck
bun test
bun run start
```

## Graceful shutdown

The process traps `SIGINT` and `SIGTERM`: it stops accepting connections, waits for the requests in progress to be answered, closes every database pool, then exits `0`. The wait is at most `REQUEST_TIMEOUT_MS` plus 2 seconds (30 seconds when the timeout is `0`), so give the service manager a longer stop timeout than that (systemd's 90 seconds is enough; `docker stop` allows only 10 unless you pass `-t`). A second signal stops it at once. Container orchestrators and `systemctl stop` therefore get a clean teardown without leaking MariaDB connections.

## Troubleshooting

!!! warning "Common deployment issues"
    - **`connect ECONNREFUSED 127.0.0.1:3306`** — MariaDB is not reachable; check it is running and that `DB_HOST`/`DB_PORT`/`DB_USER`/`DB_PASSWORD` are correct.
    - **`404 Unknown database`** — the `{db}` path segment is not in the `DB_NAMES` allowlist. Add it and restart.
    - **`Invalid environment variables`** at startup — a value failed Zod validation (e.g. a non-numeric `PORT`, a `DEPLOYMENT_MODE` outside `apache|nginx|standalone`, or an empty `DB_NAMES`). The log lists the offending fields.
    - **`429 Too Many Requests`** — the per-IP token bucket is empty; wait, or raise `RATE_LIMIT_RPM`. Behind a proxy, ensure `TRUST_PROXY=true` so limits track the real client IP.
    - **`401`** on every request — `API_KEYS` is set but the client is not sending a matching `X-API-Key`.
    - **MCP unreachable** — ensure `MCP_ENABLED=true`; the endpoint is served at `${BASE_PATH}${MCP_PATH}` (default `/publication/server_api/v2/mcp`), and proxies must not buffer its SSE stream.

## Related

- [v2 API overview](index.md) — the version landing page.
- [Endpoints](endpoints.md) — full route reference.
- [Querying](querying.md) — filters, sorting, pagination and relation resolution.
- [HTTP semantics](http_semantics.md) — error model, caching headers, batch and rate limiting.
