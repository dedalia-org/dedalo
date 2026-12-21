# WC-2026-12-20-edge-one-exit — every HTTP response leaves through one exit: header set, cache class, CORS

- **Date:** 2026-12-20 (code-quality program, plan Q4.1; register P2-2 / P3-4).
- Code: the table `src/core/edge/routes.ts` (`EDGE_ROUTES`), the exit `src/core/edge/finalize.ts` (`finalizeEdgeResponse`, `cacheControlFor`), the failure door `src/core/edge/failure.ts` (`edgeFailureResponse`), the router `src/server.ts` (`handleRequest`, `EDGE_HANDLERS`).

## The rule

Every response `handleRequest` returns — a door's success or refusal, the route-level 404 — and the process-level 500 and the holding listener's 503 get, WHERE ABSENT, the engine header set (`ENGINE_RESPONSE_HEADERS`: `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`, `Referrer-Policy`, the page `Content-Security-Policy`); a door's own value (the media sandbox CSP, the tile proxy's) is never replaced. `Cache-Control` follows the door's class: `no-store` doors are forced to it; `revalidate` doors (tool assets, the client tree) default to `no-cache`; `handler` doors keep their own value or get `no-store`. Every status ≥ 400 is `no-store` unless its own value already keeps SHARED caches out (`no-store`, or `private` — the tile proxy's absent-tile 404 keeps `private, max-age=120`, so the browser stops re-asking a tile the provider does not have); on a `no-store` door even that becomes `no-store`. The API doors (`api_preflight`, `api_upload`, `api`) carry the CORS headers on every response.

## Shape before → after

| Response | Before | After |
|---|---|---|
| raw view, environment view, counters, upload endpoint, text-tag factory, tile-proxy refusals | no engine header set (the tile refusal had nosniff only) | the full set |
| any refusal (401/404/429…) | `Cache-Control` as the door set it (often none) | `no-store` (a `private` value of the door's own is kept) |
| holding listener's 503 (boot cannot read the data version) | the engine header set, no `Cache-Control` | the set + `no-store` |
| anonymous JSON API answer | no `Cache-Control` | `no-store` (authenticated answers were already) |
| API body-cap / structure / malformed-JSON refusal, allowed Origin | no `Access-Control-Allow-Origin` (an opaque network error in the browser) | `Access-Control-Allow-Origin` + `Vary: Origin` (never `Allow-Credentials`) |
| `/<anything>/core/component_text_area/tag/` (dev listener) | answered by the tag factory (suffix match) | only `/dedalo/core/component_text_area/tag/`, as every proxy routes it (`location =`); other paths fall to the client tree |
| a static door's 404 (tools, libs, model store, release archives) | its own JSON 404 without the header set | the same converter envelope, with the set and `no-store` |

Bodies are unchanged: every refusal is still the converter's envelope v2 (`resource.not_found` etc.).

## Gates

`test/unit/edge_routes_native.test.ts` (every door through the real `handleRequest`, success and refusal — red before Q4.1; precedence declared == computed; CORS on the early API refusals in a child booted with an allowed origin — red before Q4.1), `test/unit/cors_native.test.ts` (the API doors, read off the table), `test/unit/ops_health_db_down.test.ts` (the holding 503's headers), `test/unit/map_tile_proxy_native.test.ts` (the routed absent-tile 404 keeps its private lifetime).

**Fixture interaction (DEC-14b):** the frozen ORACLE store records bodies, not these headers; no fixture changes.
