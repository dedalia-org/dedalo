# WC-2026-12-23-publication-api-v2-request-body-413 — a body over `MAX_BODY_SIZE` is a problem document

- **Date:** 2026-12-23 (RC deep audit phase C2 re-audit: RDA-825, lane M).
- **Code:** `publication/server_api/v2/` `src/utils/request-body.ts`, `src/errors.ts` (`RequestTooLargeError`), `src/index.ts`.

## Shape before

`Bun.serve` refused the body before the API saw it: an empty `413`, with no problem document and no CORS headers, so a page on another origin saw a network error.

## Shape after

`POST /batch` and the MCP endpoint answer `413` `application/problem+json`, type `…/request-too-large`, title `Request Too Large`, with the CORS headers, for a declared `Content-Length` and for a chunked body alike.

## Compatibility

Same status, same limit. The server itself still refuses a body over 16 times `MAX_BODY_SIZE` (1 MiB by default) with the bare `413`.

## Gates

Package: `tests/batch-contract.test.ts`, through a real listener.
