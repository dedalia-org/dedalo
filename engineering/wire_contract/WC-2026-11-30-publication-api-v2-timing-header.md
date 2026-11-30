# WC-2026-11-30-publication-api-v2-timing-header — Publication API v2 reports its processing time in the `X-Response-Time` header only; JSON bodies are served as the handler serialised them

- **Date:** 2026-11-30 (deep RC audit 2026-11-29, RCX-118, W7).
- **API version:** ships in Publication API **2.2.0** (was 2.1.0; `API_VERSION`, `package.json` and the OpenAPI `info.version` bumped together — W7 review #18, gate `publication/server_api/v2/tests/version-agreement.test.ts`).
- **Decision:** none beyond the audit's fix (header only, no re-parse).
- **Why:** `middleware/timing.ts` merged `meta.response_time_ms` into every JSON 200 by
  `res.text()` → `JSON.parse` → `JSON.stringify` — three extra copies of a body that can run to
  hundreds of MB (a `limit=1000` page of transcriptions), on every response, to add one number
  the `X-Response-Time` header already carried.
- **Shape before:** JSON success bodies (`200`, `application/json`, object envelope) carried
  `meta.response_time_ms` (a number, ms, 2 decimals), merged into an existing `meta` or creating
  one; also the `X-Response-Time: <n>ms` header.
- **Shape after:** the `X-Response-Time: <n>ms` header only, on every response. The body is
  exactly what the handler serialised: no `meta.response_time_ms`, and no `meta` object on a
  response whose handler wrote none (the record list, the search). `meta.section_id`,
  `meta.languages` and every other handler-written key are unchanged. OpenAPI `Meta` loses the
  property.
- **Compatibility:** none carried — a client that read `meta.response_time_ms` reads the header.
  No engine or client code in this repository read it (the Dédalo client does not call v2).
- **Gates:** `publication/server_api/v2/tests/middleware.test.ts` (*never rewrites a JSON body*,
  *passes the body through as a stream, without reading it*),
  `publication/server_api/v2/tests/response-bounds.test.ts` (*timing no longer rewrites the body*,
  through the real chain). No parity gate covers v2; no fixture re-harvest.
