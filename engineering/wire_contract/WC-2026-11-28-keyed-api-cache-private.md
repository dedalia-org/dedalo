# WC-2026-11-28-keyed-api-cache-private — publication API v2 with API_KEYS answers `private` + `Vary: X-API-Key`

- **Date:** 2026-11-28 (RCD-29, rc delta audit 2026-11-27).
- **Decision:** none new — a keyed deployment's responses are not public data.
- **Shape before (PHP):** no PHP counterpart (v2 is TS-native). The v2 cache layer emitted
  `Cache-Control: public, max-age=<CACHE_MAX_AGE>` and `Vary: Accept-Encoding` whether or not
  `API_KEYS` was set. A shared cache (CDN, nginx `proxy_cache`) treats `X-API-Key` as an ordinary
  header, not `Authorization`, so it served a keyed 200 to a keyless client within max-age.
  The gzip layer also OVERWROTE `Vary`, so no inner token could survive it.
- **Shape after (TS):** with `API_KEYS` non-empty a cacheable 200/304 carries
  `Cache-Control: private, max-age=<N>` (`private, no-cache` when `CACHE_MAX_AGE=0`) and
  `Vary: Accept-Encoding, X-API-Key` (`cacheControlFor`, `withHttpCache` in
  `publication/server_api/v2/src/middleware/http-cache.ts`). Both layers now APPEND to `Vary`
  (`src/middleware/vary.ts`, case-insensitive dedupe). Open API (no keys): unchanged
  (`public, max-age=N` / `no-cache`, `Vary: Accept-Encoding`). ETag/304 unchanged in both modes.
- **Reason:** a key gate whose answers a proxy re-serves to anyone is no gate; `private` keeps
  the client's own revalidation cache, `Vary: X-API-Key` keeps even that keyed per key.
- **Gate reconciliation:** `publication/server_api/v2/tests/http-cache.test.ts` (RCD-29 block:
  both modes, both max-age regimes, 304, gzip layer, default from a process started with
  `API_KEYS`). No parity gate covers v2 headers; no fixture change, no re-harvest.
