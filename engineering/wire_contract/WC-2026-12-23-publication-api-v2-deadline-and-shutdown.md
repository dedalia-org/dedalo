# WC-2026-12-23-publication-api-v2-deadline-and-shutdown — the deadline covers the wait for a connection, and a stop answers what it accepted

- **Date:** 2026-12-23 (RC deep audit phase C2, fix lane S3: RDA-423, RDA-458, RDA-526, RDA-541).
- **Code:** `publication/server_api/v2/src/db/pool.ts` (`reserveInTime`), `src/middleware/{compress,timeout}.ts`, `src/app.ts`, `src/listen.ts` (`idleTimeoutSeconds`), `src/shutdown.ts`, `src/routes/health.ts`.

## Shape before

- The wait for a free database connection was outside the deadline; a connection quiet for 10 seconds was closed by the server before the `504` could be sent.
- An answer ready at the deadline could still turn into a `504` while it was compressed.
- `GET /health` over a database that hangs answered a `504` naming no database.
- `SIGTERM` cut the requests in progress.

## Shape after

- The wait is inside `REQUEST_TIMEOUT_MS`; the client receives the `504`.
- A finished answer is sent uncompressed when the deadline passes.
- `/health` gives each database 3 seconds (or half of what is left) and answers its own `503`, with `error` against the ones that did not reply.
- `SIGTERM`/`SIGINT` answer the requests in progress, for at most the deadline plus 2 seconds (30 seconds without one).

## Gates

- Package: `tests/pool.test.ts`, `tests/sec7_wave7_pubapi_security.test.ts`, `tests/unix-socket.test.ts` (a real process, a real signal).
