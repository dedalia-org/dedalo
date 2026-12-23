# WC-2026-12-23-publication-api-v2-cors-mcp-protocol-version — the preflight allows the header an MCP client sends

- **Date:** 2026-12-23 (RC deep audit phase C2 re-audit: RDA-804, lane M).
- **Code:** `publication/server_api/v2/` `src/security/cors.ts` (`ALLOWED_REQUEST_HEADERS`).

## Shape before

`Access-Control-Allow-Headers: Content-Type, X-API-Key, If-None-Match`. An MCP client sends `Mcp-Protocol-Version` from its second request on, so in a browser on another origin it stopped after `initialize`.

## Shape after

`Access-Control-Allow-Headers: Content-Type, X-API-Key, If-None-Match, Mcp-Protocol-Version`.

## Compatibility

Additive.

## Gates

Package: `tests/cors.test.ts` drives the documented SDK client and checks every header it sends.
