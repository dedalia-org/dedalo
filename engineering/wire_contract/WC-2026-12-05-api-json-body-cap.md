# WC-2026-12-05-api-json-body-cap — the API JSON body is capped by caller class before it is parsed

- **Date:** 2026-12-05 (RC deep audit RCX-001, owner ruling D2, lane W3).
- **Why:** the API POST branch ran `request.json()` before the session was resolved and before
  any size check, under one route-blind ceiling (`SERVER_MAX_BODY_BYTES`, 256 MiB — sized for an
  upload chunk). A 64 MiB anonymous body of `[{},{},…]` measured +1.8 GB RSS and 700 ms of
  synchronous parse; 256 MiB ≈ 7 GB. One credential-free request could OOM the engine.
- **Shape before:** any JSON body up to 256 MiB was buffered whole and parsed, anonymous or not;
  an oversize body (> 256 MiB) was cut by Bun at the transport.
- **Shape after:** the session is resolved from the cookie first and picks the cap — no live
  session: `SERVER_MAX_JSON_BODY_ANON_BYTES` (default 65536); a live session:
  `SERVER_MAX_JSON_BODY_AUTH_BYTES` (default 8388608). A declared `Content-Length` above the cap
  is refused without reading; a stream (chunked, or a lying length) is abandoned the moment it
  passes the cap. Refusal: HTTP 400, envelope v2 `ok:false`, `error.code`
  `request.body_too_large` (new code, category `caller`, disclosure `operator`, not retryable).
  The body is never truncated. The multipart upload branch is unchanged (its own path, its own
  ceiling `SERVER_MAX_BODY_BYTES`).
- **Compatibility:** the vendored client never sends an anonymous body near 64 KiB (login,
  language change) nor an authenticated JSON body near 8 MiB (record content travels in
  `rqo.data`; media travels as multipart chunks). An integrator posting larger JSON bodies must
  raise the key, or split the request.
- **Gates:** `test/unit/api_json_body_cap_native.test.ts` — through the real door
  (`handleRequest`): declared-length refusal pulls no body; a 256 MiB unbounded stream is
  abandoned at cap + one chunk with a bounded heap delta; the authenticated cap admits what the
  anonymous cap refuses. Mutant (door restored to `request.json()`): 3 legs red.
