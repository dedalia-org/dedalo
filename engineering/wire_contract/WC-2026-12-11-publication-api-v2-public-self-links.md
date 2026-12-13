# WC-2026-12-11-publication-api-v2-public-self-links — Publication API v2: pagination Link and problem instance carry BASE_PATH

- **Date:** 2026-12-11 (RC deep audit RCY-107, Phase C lane C6-V2).
- **Decision:** every self-reference the API emits is `config.BASE_PATH` + route path
  (`publication/server_api/v2/src/utils/base-path.ts` `publicPath`) — the rule discovery and docs
  already followed — never the request path as Bun received it.
- **Shape before → after:**
  - **`Link` (rel=next/prev, list and search routes)**: the received path. Behind a prefix-stripping
    proxy — the shipped `apache/dedalo_api.conf` (Mode A, the documented default) and
    `nginx/dedalo_api.conf` — that is `</dedalo_web/tables/interview/records?…>`, which a client
    resolves OUTSIDE the API mount → `</publication/server_api/v2/dedalo_web/tables/interview/records?…>`
    whatever the proxy forwarded. Behind a prefix-preserving proxy: unchanged (exactly one prefix).
  - **RFC 9457 `instance`**: same rule; on a prefix-stripping deployment it gains the prefix; on direct
    loopback access it now names the public path too.
- **Unchanged:** the query string (filters, sort, `limit`, the moved `offset`); relative references.
- **Compatibility:** a client that followed `Link` behind the shipped proxies was broken; a client that
  compared `instance` to its own request path sees the public path (the one it requested).
- **Gate:** `publication/server_api/v2/tests/public-links.test.ts` (publicPath; Link from a prefix-less
  request; through the chain, Link and problem `instance`); `tests/error-handler.test.ts` and
  `tests/integration.test.ts` `instance` expectations moved to the public path. No parity gate covers
  v2; no fixture re-harvest.
