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
- **Amended 2026-12-05 (review of 712d168dc7):**
  - The cap is picked by a READ-ONLY probe of the cookie (`bodyCallerClass`: no `last_seen`
    touch). The session the dispatcher runs as is read AFTER the body, so a session revoked or
    expired while its body uploads is answered as a caller without one (`auth.not_logged` for
    a login-only action), never dispatched.
  - Refusal order for a cookie that names a DEAD session (revoked, expired, unknown): a body
    over the anonymous cap is answered HTTP 401 `auth.not_logged` (unread when its length is
    declared; abandoned at the anonymous cap when streamed), never `request.body_too_large`,
    so the client's relogin-then-retry recovery still fires for a large save. A body that fits
    the anonymous cap reaches the dispatcher, which gives the same verdict.
  - The whole body must arrive within `SERVER_JSON_BODY_READ_TIMEOUT_MS` (default 120000, clamped to 1000–3600000 so it stays inside setTimeout range) of
    wall clock: else HTTP 400 `request.body_timeout` (new code, category `caller`, disclosure
    `operator`, retryable). A trickled body restarts the server's idle timeout on every chunk,
    so the idle timeout alone never ended it.
  - The stream is read through the one capped reader (`ssrf_guard.ts` `readBytesCapped`).
- **Compatibility:** the vendored client never sends an anonymous body near 64 KiB (login,
  language change) nor an authenticated JSON body near 8 MiB (record content travels in
  `rqo.data`; media travels as multipart chunks). An integrator posting larger JSON bodies must
  raise the key, or split the request.
  - **Addendum 2026-12-12 (RCY-023, owner ruling (c)):** the line above was false for two doors —
    `identify_by_image` and the assistant took pictures INLINE, declared up to 8 MiB / 15 MiB.
    The cap stays; pictures past an inline ceiling go through the multipart door and are sent
    by reference: WC-2026-12-12-inline-images-multipart-door. `request.body_too_large`'s
    message now names that door.
- **Gates:** `test/unit/api_json_body_cap_native.test.ts` — through the real door
  (`handleRequest`): declared-length refusal pulls no body; a 256 MiB unbounded stream is
  abandoned at cap + one chunk with a bounded heap delta; the authenticated cap admits what the
  anonymous cap refuses. Mutant (door restored to `request.json()`): 3 legs red.
  Amendment legs: a session destroyed mid-upload → 401 `auth.not_logged` (mutant: session
  read before the body → red); dead cookie + body over the anonymous cap → 401 `auth.not_logged`,
  declared length unread, streamed body pulled ≤ anonymous cap + one chunk (mutants: dead
  answered `body_too_large`; cap chosen by cookie presence → red); a fitting body in five chunks
  dispatches `ok:true`; a stalled body and a 20 ms trickle both end at the deadline with
  `request.body_timeout` (mutant: no deadline → red); the declared-length leg now counts the
  bytes enqueued (mutant: length check removed → red). Shipped defaults are asserted against the
  catalog, every bound against the live caps.
