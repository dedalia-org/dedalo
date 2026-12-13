# WC-2026-12-12-inline-images-multipart-door — a picture larger than a JSON request can carry goes through the multipart upload and is sent by reference

- **Date:** 2026-12-12 (RC delta re-audit RCY-023, owner ruling (c); C12 Wave A leftover).
- **Decision:** owner ruling (c): `SERVER_MAX_JSON_BODY_AUTH_BYTES` stays 8 MiB (D2 stands);
  images move to the existing multipart door for `dd_identify_api` and the assistant
  (`dd_mcp_api`); an inline image past what fits is refused typed, naming that door, never a
  bare body-too-large. DEC-12 gate: `test/unit/api_json_image_budget_native.test.ts`.
- **Why:** both handlers DECLARED inline pictures the request door could never deliver —
  `identify_by_image` 8 MiB decoded (~11.2M base64 chars, a 12 MiB key budget), the assistant
  ~5 MiB per image and ~15 MiB per turn (24 MiB key budget) — under an 8 MiB JSON body cap and a
  4 MiB string budget (`SERVER_REQUEST_MAX_STRING_BYTES`). A photograph between ~3 MB and the
  declared ceiling was refused by a generic door (`request.budget_exceeded` string_bytes,
  `request.invalid_rqo`, `request.body_too_large`) that never said where the picture should go.
- **Shape before (TS):**
  - `dd_identify_api.identify_by_image`: `options.image` (base64 or `data:` URL) only; over
    8 MiB decoded → `identify.image_too_large`.
  - `dd_mcp_api.agent_chat` / `agent_chat_stream`: `options.images: [{media_type, data_base64}]`
    only; over 7,000,000 chars each / 21,000,000 total → `request.invalid` (message string).
  - `request.body_too_large` message: "The request body is larger than this server accepts".
- **Shape after (TS):**
  - **Inline ceiling** `INLINE_IMAGE_MAX_BASE64_CHARS` = 3,000,000 base64 chars (~2.2 MB
    decoded; `src/core/api/inline_files.ts`): per image and per request (the assistant's
    attachments together). Checked at the API parse door BEFORE the structural walk and the
    schema (`assertInlineFilesFit`, on `options.image` and `options.images[].data_base64`), and
    again by each handler. Refusal: HTTP 400, `request.inline_file_too_large` (new code,
    category `caller`, disclosure `operator`, not retryable, `details.max_bytes` = 2,250,000,
    MCP hint naming the door), its message naming the multipart upload.
  - **By reference** — the multipart door (a `multipart/form-data` POST to the API path,
    unchanged) stages the file and answers `file_data {key_dir, tmp_name, …}`; the JSON request
    names it:
    - `identify_by_image`: `options.image_ref: {key_dir, tmp_name}` (new, optional; wins over
      `image`), up to `MAX_IMAGE_BYTES` 8 MiB decoded (unchanged), sniffed as before. A malformed
      reference, or one naming no staged file of the SESSION user's → `identify.missing_image`;
      over the ceiling → `identify.image_too_large` (now with `details.max_bytes`).
    - `agent_chat*`: an `images[]` entry may be `{key_dir, tmp_name}` (new) instead of
      `{media_type, data_base64}`: up to 5 MiB decoded each, 15 MiB per turn, ≤ 8 entries; the
      media type is SNIFFED (jpeg/png/webp/gif), never declared. Violations → `request.invalid`
      (message string, as before).
    - The reference is read from the caller's own staging dir only (the user id comes from the
      session, never the reference); one safe segment each; a partial transfer is never read;
      size from `stat` before any byte is buffered; the file is read, not consumed (retry after
      a relogin). Its lifetime is bounded — see the 2026-12-13 amendment.
  - `request.body_too_large` message names the multipart door for files and images (+ MCP hint).
  - Per-key parse budgets (`OPTIONS_KEY_BUDGETS`): `image` 12 MiB → 3,200,000; `images`
    24 MiB → 3,200,000 (`history` unchanged).
  - The vendored assistant client uploads an attachment through `create_transfer` (key_dir
    `assistant`) and sends `images: [{key_dir, tmp_name}]`; no web client calls
    `identify_by_image`.
- **Compatibility:** an integrator sending an inline image ≤ 3,000,000 base64 chars is
  unaffected. One sending a larger one (allowed before up to 8 MiB decoded for identify, 5 MiB
  per image for the assistant) now gets `request.inline_file_too_large` and must upload first.
  An external MCP client over JSON-RPC is outside this entry (see the RCY-023 caveat report).
- **Amended 2026-12-13 (review round 2 S3 of 8d5a784870):** the first text said "the staging
  sweep removes it" — false: `staging_gc.ts` never collected a COMPLETED staged file, so every
  referenced picture stayed in the user's staging quota (shared with real media uploads, no UI
  frees it) until uploads were refused. Now:
  - a reference names only a file in a reserved staging dir, `assistant` or `identify`
    (`REFERENCE_IMAGE_KEY_DIRS`); any other `key_dir` → `identify.missing_image` /
    `request.invalid`, as a malformed reference;
  - a file there expires `REFERENCE_IMAGE_TTL_MS` (1 h) after its staging (its mtime, stamped
    with the engine's clock at staging — network media may set another): older, it is refused
    (`identify.missing_image` "…older than one hour — upload the picture again" / assistant
    `request.invalid` "…attach it again") and deleted with its preview thumbnail and
    display-name record by the next sweep of that dir — the uploading user's own sweep, run
    before EVERY upload's quota check (`upload.ts` receiveUpload → `sweepReferenceImages`), or
    the install-wide walk (at most hourly, triggered by an upload or a staging listing). An
    expired file never counts against an upload; on an idle install it may stay on disk until
    the next walk.
  - the refusal texts and MCP hints of `request.inline_file_too_large` / `request.body_too_large`
    name the key_dir to upload with.
  Gate: `test/unit/staging_reference_images_native.test.ts`.
- **Gate reconciliation:** TS-only actions; no parity fixture.
- **Fixture interaction (DEC-14b):** none — no re-harvest.
