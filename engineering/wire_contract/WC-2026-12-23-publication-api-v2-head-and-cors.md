# WC-2026-12-23-publication-api-v2-head-and-cors — HEAD on every GET route; CORS headers a page can use

- **Date:** 2026-12-23 (RC deep audit phase C2, fix lane S3: RDA-478, RDA-511, RDA-512, RDA-575).
- **Code:** `publication/server_api/v2/src/router.ts`, `src/app.ts` (`withoutHeadBody`), `src/middleware/http-cache.ts`, `src/security/{cors,client-ip}.ts`.

## Shape before

- `HEAD` on a `GET` route: `405`, `Allow: GET`.
- A page could not send `If-None-Match` across origins, nor read `Link`, `ETag` or `X-Response-Time`.
- An `X-Forwarded-For` entry with a port was not recognised as an address, so all such clients shared one rate-limit bucket.

## Shape after

- `HEAD` answers the status and headers of its `GET`, no body; `Allow: GET, HEAD`. It costs one token and needs the key, like the `GET`.
- `Access-Control-Allow-Methods: GET, HEAD, POST, OPTIONS`; `Access-Control-Allow-Headers: Content-Type, X-API-Key, If-None-Match`; `Access-Control-Expose-Headers: Link, ETag, X-Response-Time, X-Request-Id, Content-Language`. Preflight and answer carry the same set.
- `v4:port` and `[v6]:port` are read as the address.
- Documented: `CORS_ORIGIN=*` also admits requests with `X-API-Key` (it always did; the manual said otherwise).

## Gates

- Package: `tests/router.test.ts`, `tests/cors.test.ts`, `tests/budget.test.ts`.
