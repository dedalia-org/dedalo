# Security

How the Publication API v2 protects a public, read-only dataset: query-injection defenses, denial-of-service bounds, rate limiting, optional API-key authentication and CORS.

The API exposes published data that is meant to be public, so the threat model is not *who can read* but *how much load and how much malformed input* an anonymous client can throw at the server. Every defense below is enforced server-side and needs no per-request configuration; you tune it through environment variables.

## Read-only by design

There is no write endpoint. The router registers only `GET` data routes (each also answers `HEAD`) plus `POST /batch` (which itself can only dispatch GET data routes) and `POST /mcp`; any other method on a known path returns `405 Method Not Allowed` with an `Allow` header.

Defense in depth means the application code is read-only **and** the database account should be too. Point the API at a MariaDB user that has been granted `SELECT` only on the publication databases:

```sql
CREATE USER 'readonly_user'@'%' IDENTIFIED BY 'your_password';
GRANT SELECT ON dedalo_web.* TO 'readonly_user'@'%';
FLUSH PRIVILEGES;
```

```env
DB_USER=readonly_user
DB_PASSWORD=your_password
DB_NAMES=dedalo_web
```

!!! note
    `DB_USER` defaults to `readonly_user`. The name is a convention, not a guarantee — what matters is that the grant is `SELECT`-only, so an unexpected code path can never mutate data.

## SQL-injection defense

The query layer never interpolates client input into SQL text. There are exactly two kinds of client-supplied SQL input, and each has its own gate:

- **Values** (filter values, `q`, `terms`, `limit`, `offset`, pagination, `section_id`) are always bound as positional `?` parameters. They never touch the SQL string.
- **Identifiers** (database, table, column and sort field names) are validated against a strict regex and only then wrapped in backticks. The pattern is:

    ```text
    ^[A-Za-z_][A-Za-z0-9_]*$
    ```

    A name must start with a letter or underscore and contain only letters, digits and underscores — no spaces, dots, quotes, parentheses or SQL keywords survive. Tables additionally must appear in the per-request schema, and databases must be in the `DB_NAMES` allowlist (`assertKnownDb`); an unknown name is a `404`, never a query.

A name that is not a column of the table is refused before any query on the table runs:

```bash
# Column name contains a quote → 400 validation error, the records are not read
curl "http://localhost:3100/publication/server_api/v2/dedalo_web/tables/interview/records?fields=title%27"
```

```json
{
  "type": "https://dedalo.dev/api/problems/validation-error",
  "title": "Validation Error",
  "status": 400,
  "detail": "Unknown column(s) \"title'\" in table \"interview\"",
  "instance": "/publication/server_api/v2/dedalo_web/tables/interview/records?fields=title'",
  "unknown_columns": ["title'"],
  "valid_columns": ["section_id", "lang", "code", "title", "rsc36"]
}
```

!!! warning
    Because values are bound, a `like` filter such as `filter[code][like]=OH-%` treats `%` as a SQL wildcard *inside the bound value* — that is matching behaviour, not injection. The value can never break out of the string literal.

## Denial-of-service bounds

Several independent caps keep a single request (or a flood of them) from monopolising CPU, memory or a database connection.

| Bound | Limit | Configurable via |
|-------|-------|------------------|
| Rows per page | `limit` max `1000` (`MAX_LIMIT`), default `100` | request `limit` param |
| Rows skipped | `offset` max `100000` (`MAX_OFFSET`) | request `offset` param |
| Filters per request | `25` (`MAX_FILTERS`); `lang` is not counted | — |
| Values per `in` / `not_in` list | `100` (`MAX_IN_VALUES`) | — |
| Length of one filter value | `1024` characters (`MAX_FILTER_VALUE_LENGTH`) | — |
| `like` pattern | `256` characters (`MAX_LIKE_LENGTH`), `6` wildcards `%` or `_` (`MAX_LIKE_WILDCARDS`) | — |
| Sort fields | `5` (`MAX_SORT_CLAUSES`) | — |
| Length of `q` and `terms` | `512` characters | — |
| Words in a search `q` | `20` (`MAX_FULLTEXT_TERMS`); a phrase counts each of its words | — |
| Truncation wildcards (`word*`) in `q` | `6` (`MAX_FULLTEXT_WILDCARDS`), each after at least `2` characters (`MIN_FULLTEXT_PREFIX_LENGTH`) | — |
| Nested parentheses in `q` | `3` levels (`MAX_FULLTEXT_PAREN_DEPTH`) | — |
| Length of a tipo parameter | `64` characters (`MAX_TIPO_LENGTH`) | — |
| Fragment search terms | `10` distinct terms (`MAX_FRAGMENT_TERMS`); further ones are ignored | — |
| Fragment term length | `64` characters per term (`MAX_TERM_LENGTH`) | — |
| Text searched for excerpts | `1000000` characters of one text (`MAX_SCAN_LENGTH`), `2000000` in one request (`MAX_REQUEST_SCAN_CHARS`), each text counted once whatever the number of terms; past either, a `fragments.scan_truncated` notice names the records | — |
| Audiovisual transcription walked per request | the whole text (the speaking rate and an indexation tag can be anywhere in it), in one linear pass; the working memory stays a few bytes per character of the transcription, whatever its markup | — |
| Fragment excerpt length | `max_characters` 10–5000, default `320` | request param |
| Fragment occurrences | `max_occurrences` 1–10, default `1` | request param |
| Batch size | `20` queries (`MAX_BATCH_QUERIES`), run at most `2` at a time (`1` when `DB_POOL_MAX` is 3 or less) under one shared deadline | `DB_POOL_MAX` |
| Relation depth | `3` nested levels (`MAX_RESOLVE_DEPTH`) | — |
| Related rows per cell | `50` ids (`MAX_RESOLVE_ROWS`); a longer relation is cut with a `resolve.truncated` notice, a longer `dd_relations` cell with a `resolve.inverse_truncated` one; the tapes of an interview past the 50th are named in a `fragments.scan_truncated` notice | — |
| Resolve-map keys | `10` columns per request (`MAX_RESOLVE_KEYS`), the levels a dotted path passes through included | request `resolve_*` param |
| Database statements per request | `500` (`MAX_QUERIES_PER_REQUEST`) → `429` | — |
| Rows read per request | `20000` (`MAX_ROWS_PER_REQUEST`) → `413` | — |
| Data read per request | ~32 MB (`MAX_RESULT_BYTES_PER_REQUEST`, the UTF-8 bytes of the JSON the rows are sent as; a resolved row placed under several cells is charged once per copy at that same weight, and what a search adds to its rows — result previews, fragment excerpts — is charged as it is built) → `413` | — |
| Rows per resolve statement | related ids × `32` (`MAX_RESOLVE_ROWS_PER_ID`) | — |
| Resolve target column | one record per id: on a column that is not alone a unique index the last match (highest `section_id`) wins, reported in `notices` (one per value, at most 50, then a count) and logged | request `resolve_relations` |
| MCP JSON-RPC batch | `20` messages, one rate-limit token each, run one at a time | — |
| Notices per response | `50` ambiguous matches (`MAX_RESOLVE_NOTICES`), each value cut at `200` characters (`MAX_NOTICE_VALUE_CHARS`) | — |
| Health probe | `3000` ms per database (`HEALTH_PROBE_TIMEOUT_MS`), never more than half of what is left of the request | — |
| Request timeout | `REQUEST_TIMEOUT_MS`, default `10000` | env var |
| Statement timeout | `DB_STATEMENT_TIMEOUT_MS`, default `10000` (MariaDB `max_statement_time`) | env var |

Every one of these is declared **once**, in `src/validators.ts` / `src/constants.ts`, and parsed by
**both** entry layers — the REST routes and the MCP tools — then clamped again at the SQL boundary.
A bound that only one door imports is not a bound: until the 2026-08-26 audit the MCP tools declared
their own unbounded `limit`, so an agent could request an entire table.

A parameter over its bound is a `400`, never a silent clamp, with one exception: fragment `terms`
after the tenth are ignored. A bound met by the DATA — a long text, a long relation — cuts the
answer, and a `notices` entry says so. Asking for more work than one request may buy — page size ×
resolve keys × related rows × depth — is a `429` from the per-request query budget, which is counted
where statements are actually issued. The same budget also counts what the statements RETURN —
rows and their estimated size, charged where every result set is read — and a request past either
is a `413` (`response-too-large`) before the read that would cross it is sent — a read in flight
counts against the allowance the moment its size is measured, so concurrent `/batch` queries cannot
each see an empty budget. A `/batch` envelope and an MCP `POST` share one allowance across all their
queries; in a `/batch` the query it stops is answered inline and the envelope stays `200`. The query budget answers:

```json
{
  "type": "https://dedalo.dev/api/problems/request-budget-exceeded",
  "title": "Request Budget Exceeded",
  "status": 429,
  "detail": "This request exceeded its query budget of 500 database statements. Reduce the page size (limit), the number of resolve_relations keys, or split the work across requests."
}
```

The envelope of a batch is measured too, so its results together never pass the size of one response: a result
that does not fit is replaced by an inline `413`:

```json
{
  "type": "https://dedalo.dev/api/problems/response-too-large",
  "title": "Response Too Large",
  "status": 413,
  "detail": "This request would return more than one response may carry (20000 rows / 33554432 bytes). Select fewer columns (fields), reduce the page size (limit) or the resolve_relations keys, or split the work across requests."
}
```

A `POST /batch` envelope shares ONE budget with its sub-queries — re-entering the router does not
buy a fresh one.

`REQUEST_TIMEOUT_MS` races the whole handler, the wait for a database connection included: if a request is still running after the deadline it returns `504`. (An answer already complete when the deadline passes is sent, uncompressed.) A race can only abandon a handler, not cancel it, so the deadline also reaches the database: every statement is sent with a MariaDB `max_statement_time` of the smaller of `DB_STATEMENT_TIMEOUT_MS` and what is left of the request, and no statement is sent once the deadline has passed. A slow statement (a FULLTEXT search, an unindexed filter) is therefore killed when its client gets the `504`, and its connection returns to the pool. A statement MariaDB kills answers the same `504`.

The MCP endpoint is exempt from the RESPONSE race only (its reply is an event stream that a race would cut, not bound): every tool call of one `POST` still runs inside that request's deadline scope, so its statements are limited to what is left of `REQUEST_TIMEOUT_MS`, none is sent after it has passed, and `DB_STATEMENT_TIMEOUT_MS` bounds each one under it — exactly as on a REST request. Setting either variable to `0` disables that bound; with both at `0` nothing limits a statement. A variable left empty takes its default (`10000`), never `0`.

```env
# ms, bounds the whole request; 0 = disabled
REQUEST_TIMEOUT_MS=10000
# ms, bounds each statement (MariaDB max_statement_time); 0 = disabled
DB_STATEMENT_TIMEOUT_MS=10000
```

Requesting more than the page cap is a validation error, not a silent clamp:

```bash
curl "http://localhost:3100/publication/server_api/v2/dedalo_web/tables/interview/records?limit=5000"
```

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

A timed-out request returns the standard problem body with status `504`:

```json
{
  "type": "https://dedalo.dev/api/problems/timeout",
  "title": "Gateway Timeout",
  "status": 504,
  "detail": "The request took too long to process",
  "instance": "/publication/server_api/v2/dedalo_web/tables/interview/records"
}
```

## Rate limiting

Every request is metered by a **token bucket per client**. Each bucket starts full with `RATE_LIMIT_RPM` tokens (default `100`); one token is spent per request and the bucket refills to its maximum every 60-second window. When a bucket is empty the request is rejected with `429 Too Many Requests`.

```env
# requests per minute per client
RATE_LIMIT_RPM=100
# an IPv6 client is its /64 network
RATE_LIMIT_IPV6_PREFIX=64
# most clients metered at once
RATE_LIMIT_MAX_BUCKETS=100000
```

A client is an IPv4 address, or an IPv6 **network**: every address in the same `/64`
(`RATE_LIMIT_IPV6_PREFIX`) shares one bucket. An IPv6 site is given at least a `/64`, so its owner
can use a new address for every request at no cost; one bucket per address would give each of
those requests a fresh quota. Spellings of one address (zero-padded, compressed, upper case, with a
`%zone`, or an IPv4 client reported as `::ffff:a.b.c.d`) are one bucket.

The number of buckets is capped (`RATE_LIMIT_MAX_BUCKETS`). When the cap is reached, clients that do
not yet have a bucket share **one** overflow bucket until room is freed; clients that already have a
bucket keep it for as long as they send at least one request per minute. A bucket can be reclaimed
once its client has sent nothing for a full minute, because it would have refilled to full anyway.
A new client at the cap takes the slot of the client idle the longest, if that client has been idle
for a minute; otherwise it uses the overflow bucket. A sweep every minute also frees idle buckets.
A flood of new addresses can therefore neither grow the server's memory, nor earn a quota per
address, nor push an active client out of its bucket.

!!! note "A batch costs one token per sub-query"
    `POST /batch` runs up to 20 queries in a single HTTP request, so it is charged for **all of
    them**, not once: a 10-query batch spends 10 tokens. If the bucket cannot afford the whole
    fan-out the batch is rejected as a unit with `429` and nothing is run — so batching is a way to
    save round trips, never a way to multiply your quota.

The client IP is taken from `X-Forwarded-For` only when a proxy is DECLARED (`TRUST_PROXY`), and
otherwise from the connection's own peer address — so the limiter buckets per caller in
`standalone` mode too. Behind a proxy the header is read from the RIGHT (see below), so a rotating
`X-Forwarded-For` cannot buy a fresh bucket in either mode.

```json
{
  "type": "https://dedalo.dev/api/problems/rate-limit-exceeded",
  "title": "Too Many Requests",
  "status": 429,
  "detail": "Rate limit exceeded. Try again later.",
  "instance": "/publication/server_api/v2/dedalo_web/tables/interview/records"
}
```

Client IP resolution depends on `TRUST_PROXY`, which is **derived from `DEPLOYMENT_MODE` when it is
not set**: `apache` and `nginx` put a proxy in front, so the forwarding headers are believed;
`standalone` is directly exposed, so they are not. When it is on, the limiter reads
`X-Forwarded-For` **from the right**: both shipped proxy configs APPEND
(nginx `$proxy_add_x_forwarded_for`, Apache `mod_proxy_http`), so the header arrives as
`<whatever the client typed>, <the address your proxy actually saw>` and only the trailing entries
were written by your own chain. The caller is the entry at `length - TRUSTED_PROXY_HOPS`
(default 1 = a single Apache/nginx in front); a header shorter than that chain is not believed at
all, and the socket peer answers instead. A port after the address (`203.0.113.7:51234`,
`[2001:db8::1]:443`, as some gateways write it) is ignored. `X-Real-IP` is never consulted: nginx sets it safely, but
Apache does not set it at all, so a client-supplied one would pass straight through.

!!! danger "Reading the FIRST hop is the bypass, not the fix"
    `X-Forwarded-For.split(',')[0]` is correct only under a proxy that OVERWRITES the header.
    Neither shipped config does, so the leftmost entry is attacker text: a caller that rotates it
    gets a fresh rate-limit bucket per request while honest callers are throttled — over an API that
    is unauthenticated by default, and where the rate limiter is the only meter. Set
    `TRUSTED_PROXY_HOPS` to the exact number of proxies **you operate**.

!!! warning "`standalone` + `TRUST_PROXY=true` does not boot"
    A directly exposed server that believes a client-supplied header has no rate limit at all — every
    request forges its own bucket. That combination is therefore refused at startup unless you also
    set `TRUST_PROXY_IN_STANDALONE=true`, which states that a proxy you control terminates every
    request (a standalone process behind someone else's load balancer). Leaving `TRUST_PROXY` unset
    is the right answer in every other case.

!!! note "`TRUST_PROXY=false` really means false"
    Both booleans (`TRUST_PROXY`, `MCP_ENABLED`) accept `true/1/yes/on` and `false/0/no/off`;
    anything else fails the boot. Until the 2026-08-26 audit they were coerced with
    `Boolean(<string>)`, which made every non-empty value — `false` included — true.

## Optional API key

Authentication is **off by default** — the dataset is public. When you do want to gate access, set `API_KEYS` to a comma-separated list; the presence of at least one key flips enforcement on for every route.

```env
# Empty (default) = open access
API_KEYS=

# One or more keys = X-API-Key required on every request
API_KEYS=key_live_abc123,key_live_def456
```

One request is exempt: the publication host's own health check, `GET /health` made straight on v2's unix
socket (`UNIX_SOCKET`), not through the web server. It answers `{ "status": "ok" }` or `"error"` with the usual `200` / `503`, and no database
name. `/health` through the web server, or on a port, needs the key like every other route.

Once enabled, clients must send the key in the `X-API-Key` header:

```bash
curl -H "X-API-Key: key_live_abc123" \
  "http://localhost:3100/publication/server_api/v2/dedalo_web/tables/interview/records"
```

A missing or wrong key returns `401`:

```json
{
  "type": "https://dedalo.dev/api/problems/unauthorized",
  "title": "Unauthorized",
  "status": 401,
  "detail": "Missing API key. Provide X-API-Key header.",
  "instance": "/publication/server_api/v2/dedalo_web/tables/interview/records"
}
```

Key comparison is constant-time: each candidate key is matched with `crypto.timingSafeEqual` (after a length check), so the validation does not leak key contents through response timing.

!!! note
    The key set is process-wide, not per-database. An empty or whitespace-only entry in `API_KEYS` is dropped, so a trailing comma never creates an accidental empty (always-matching) key.

## Restricted passages

A transcription can hold passages that may not be made public: a name, a health matter, something the witness asked to keep out. If those passages are indexed with a thesaurus term, `RESTRICTED_TERMS` keeps their text out of every answer:

```env
# Empty (default) = off
RESTRICTED_TERMS=

# The term_id of each term whose passages are not served
RESTRICTED_TERMS=ts1_23,ts1_45
```

A `term_id` is the value of that column in a published thesaurus table. The service refuses to start with a value that is not a list of them. Changing it needs a restart.

- **Only the exact terms of the list count**, as in v1. A narrower term is not included: write each one.
- A term that is published with an empty indexation restricts nothing.

On a separate publication machine, add the line to the service's `v2.env`, which an update never overwrites.

### What an answer shows

- The words of the passage are replaced by `***` and spaces. The text keeps its length, its time codes, its page marks and the marks of the other passages, so positions and video windows are still right. Inside the passage an empty `<wbr>` tag, a star or a tab may stand for the markup it held: they keep the time codes of the words after it, and a browser shows a star at most. All of them are valid in XML, except where the passage held a text that was not (a single `<z>`): there a tag or a reference of the same length stays.
- In a JSON column every text and every name inside it is blanked. If a passage starts in one of its texts and ends in another, the whole value is served as `null`.
- This happens where rows leave the database, before anything is cut from them. Records, resolved relations, search results, excerpts, audiovisual fragments, batches and the MCP tools all receive the blanked text.
- A passage under a restricted term and a public one is blanked. Where passages cross, only the shared part of the public one is blanked. A mark without its pair hides the text up to the end (or from the start).
- The restricted terms are not listed among the `terms` of an audiovisual fragment.
- It applies to every language in which the passage is marked.

### What a question can find out

A search or a filter reads the stored text, so it could confirm a hidden word without showing it. For that reason, **a record whose text holds a restricted passage answers no question about that column**, in any of its languages:

- the record is not found, or counted, by a search or a filter on that column, whichever word is asked for: words in its public part included;
- it sorts on that column as an empty value;
- the `relevance` of a search on such a column is the number of times the searched words appear in the text, not the score of MariaDB, which would be changed by the hidden words;
- a search with several words looks up each one separately, and finds the same records as MariaDB would, but for a few rare forms: inside a phrase, `ß` is not the same as `ss`. The ranking signs `>`, `<` and `~`, the distance after a phrase (`@5`), an empty phrase or group, a phrase of more than 200 characters, and `-` before words joined by punctuation are refused with a `400` on such a column;
- the `X-Response-Time` header is not sent, on any answer, while the setting is on.

The service looks up these records beforehand and leaves them out by their record number, before their text is read, so the time of an answer does not depend on what they hide. It reads each table once, all its text columns together:

- **The first question about the text of a table waits for that reading.** It takes about as long as reading the whole table once: a second or two for 300,000 records with four text columns in our tests. After 5 seconds the request gets a `503` with `Retry-After`; the reading goes on, and the question is answered when it ends. One reading may take up to 10 minutes. After that it is given up, and the next question begins another.
- **On a table that holds restricted passages, a text search reads every row**, because the search index would tell by its speed that a hidden word is there. In our tests, with texts of 10 KB, 5,000 records took up to 0.7 seconds, 20,000 took 8.5 seconds, and 60,000 never answered within the 10 seconds a request may take (`504`). Tables without restricted passages keep their speed. Keep long restricted texts in a table of their own, of a few thousand records.
- The list is renewed when a question comes and the last reading began more than 30 seconds before. Meanwhile the last list answers, for up to 10 minutes. If the restricted passages themselves have changed, it does not answer: the request waits, or gets the `503`.
- **During a long publication, questions about text may answer `503` until it ends.** While the indexation of the restricted terms, or the list of published tables, changes faster than a table can be read, every reading is out of date when it ends. Listing records and opening one by its number keep working.
- **In the transcription column, a record is left out within 30 seconds of its restricted passage being published in the thesaurus**, whether its text was read or not, and also if its text no longer has the marks. Publish the thesaurus a minute before the transcriptions, and there is no moment in which a search can find the hidden words.
- **In any other column, a record published after the last reading is not in the list.** If it holds a passage that was already restricted, a search can find it by its hidden words until the next reading ends: normally less than a minute on a site in use, and never more than 10 minutes and the time of one reading. Its text is blanked from the first moment.
- A column with more than 20,000 of these records, a table with more than 200,000, or a table without `section_id` that holds one, is not found by any text of that column.

The record is still in the lists and is found by its other columns, and its [fragments](search_and_fragments.md#text-fragments) are searched in the blanked text.

### When the passages cannot be told

- If the thesaurus cannot be read, the request fails.
- If a term of the list is in no published thesaurus table of a database, or its indexation cannot be read, **every** indexed passage of that database is blanked and the log says why. Publish the thesaurus along with the transcriptions.
- Only the transcription column of the audiovisual table (`AV_MEDIA_TABLE`, `AV_TRANSCRIPTION_COLUMN`) is known to hold the text of its own record. Any other column (an interview with the text of its tapes, for example) does not say which record each mark belongs to. There, a passage is blanked when its tag number is restricted in any record, so some public passages may be blanked too. Tag numbers are small and repeat from one record to another: with many restricted passages, most of the marked texts of those columns are blanked and cannot be searched. The more passages you restrict, the more this happens.

!!! warning "What this setting does not cover"
    - **The media files.** The voice and the image of a hidden passage are still in the video. The answer still says at which moment the passage is. If it must not be heard, do not publish the video.
    - **The subtitles.** `subtitles_url` leads to the subtitles service of API v1, or to a file. v2 does not change them, and the setting of v1 (`TERM_ID_RESTRICTED`) blanks at most one passage of a recording. For a recording with restricted passages, do not publish the subtitles.
    - **A copy of the text without marks:** a summary, a title, or a column published without the index marks.
    - **What is not indexed**, or is indexed as a whole record and not as a passage.
    - **That a passage exists**, its length, how much of it was speech, and its place in the text. The thesaurus row of a restricted term is also a published row like any other: it lists the records and tag numbers it indexes, without their text. Leave the term out of a public list in your site, or do not publish its indexation.
    - **Copies already delivered.** Browsers and proxies may keep an earlier answer until `CACHE_MAX_AGE` ends; empty a proxy or CDN cache after turning the setting on. A passage indexed later is blanked up to 30 seconds after it is published.
    - **The work of the search index.** MariaDB finds each searched word in its index before the records are left out. We measured no difference beyond the variation between equal requests: 17 ms in 100,000 records, and 1 ms in eight long recordings, with a hidden word and with a word that is nowhere. It can grow with the number of times the word is in the index.
    - **Anyone who reads the database directly.** The text is still published there, and API v1 follows its own settings. The only complete protection is not to publish the text.

## CORS

Cross-origin access is controlled by a single variable, `CORS_ORIGIN` (default `*`). It is echoed into `Access-Control-Allow-Origin`; the API always advertises `GET, HEAD, POST, OPTIONS` methods and `Content-Type, X-API-Key, If-None-Match, Mcp-Protocol-Version` request headers (the last is what an MCP client sends after its first call), with preflight cached for 24 hours (`Access-Control-Max-Age: 86400`). `Access-Control-Expose-Headers` lets a page's script read `Link`, `ETag`, `X-Response-Time` (not sent with [restricted passages](#restricted-passages)), `X-Request-Id` and `Content-Language`. An `OPTIONS` preflight is answered with `204 No Content`.

```env
# Allow any origin (default — appropriate for a fully public dataset)
CORS_ORIGIN=*

# Restrict to one site
CORS_ORIGIN=https://www.example.org
```

Credentials handling is automatic and follows the spec: `Access-Control-Allow-Credentials: true` is sent **only** when `CORS_ORIGIN` is a specific origin. With the wildcard `*` no credentials header is emitted, because browsers forbid `*` together with credentialed requests.

```bash
curl -i -X OPTIONS \
  "http://localhost:3100/publication/server_api/v2/dedalo_web/tables/interview/records"
```

```text
HTTP/1.1 204 No Content
Access-Control-Allow-Origin: https://www.example.org
Access-Control-Allow-Methods: GET, HEAD, POST, OPTIONS
Access-Control-Allow-Headers: Content-Type, X-API-Key, If-None-Match, Mcp-Protocol-Version
Access-Control-Expose-Headers: Link, ETag, X-Response-Time, X-Request-Id, Content-Language
Access-Control-Max-Age: 86400
Access-Control-Allow-Credentials: true
```

!!! warning
    `CORS_ORIGIN=*` also admits requests that carry `X-API-Key`: a key is an ordinary header, not a browser credential, so any site that knows the key can use it from a page. To limit keyed browser requests to your own site, set `CORS_ORIGIN` to its origin. Only cookies and other browser credentials need a named origin to work at all.

## Hardening checklist

A reasonable production posture for a public deployment:

- Use a `SELECT`-only MariaDB user (`DB_USER`) scoped to exactly the databases in `DB_NAMES`.
- Keep `REQUEST_TIMEOUT_MS` at a sane non-zero value.
- Tune `RATE_LIMIT_RPM` to your traffic; leave `TRUST_PROXY` unset unless your topology is not what `DEPLOYMENT_MODE` says it is.
- Set `API_KEYS` if the data must be gated, and pin `CORS_ORIGIN` to your front-end origin if browsers send the key: with `*`, a page on any site may send it.
- If some passages of the transcriptions are not public, set [`RESTRICTED_TERMS`](#restricted-passages), and read what it does not cover.
- Terminate TLS at the reverse proxy (see the Apache/Nginx deployment modes).

## Related

- [Version landing](../index.md) — Publication API v2 overview and setup
- [Endpoints](endpoints.md) — full route list, methods and response envelopes
- [Querying](querying.md) — filters, sorting, pagination and relation resolution
- [HTTP semantics](http_semantics.md) — Problem Details errors, caching/ETag and rate-limit responses
