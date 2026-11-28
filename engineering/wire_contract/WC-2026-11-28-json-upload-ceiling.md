# WC-2026-11-28-json-upload-ceiling — a component_json upload is refused above 64 MB before it is read

- **Date:** 2026-11-28 (RC delta audit RCD-16, S2).
- **Decision:** none needed — resource bound on a read door; same class as the CSV ingest
  ceiling (DOS-04, `CSV_INGEST_MAX_BYTES`).

## Shape before

`tool_upload` `process_uploaded_file` on a `component_json` read the whole staged file
(`Bun.file(source).bytes()`), strict-UTF-8 decoded it and `JSON.parse`d it with no size check.
The only bound was the upload ceiling `DEDALO_UPLOAD_MAX_SIZE_BYTES` (2 GiB default, sized for
video masters): a level-2 editor's 1.5 GB `.json` held bytes + string + object graph (several
GB) in the shared server.

## Shape after

`readStagedJsonValue` (`tools/tool_upload/server/staged_json.ts`) stats the staged path and
refuses a file over `JSON_UPLOAD_MAX_BYTES` (64 MiB, bytes on disk) BEFORE opening it; the read
itself is bounded on the open descriptor (a file grown past the bound after the stat is refused,
not buffered). Refusal: `media.too_large` (400, public, not retryable), public message
`<file name>: the file is too large for this field (<size> bytes; the limit is 64 MB).`,
coordinates `{size, max}`. Nothing is written; the staged file stays for the ordinary staging
sweep (as with invalid JSON). Invalid UTF-8 / JSON keeps `media.upload_rejected`, byte-unchanged.
Every upload ≤ 64 MiB is byte-unchanged.

## Reason

The parsed value lands in ONE matrix row's jsonb, carried by every read of that record; no real
structured value approaches 64 MB, and an unbounded parse is a shared-server stall/OOM.

## Gate reconciliation

`test/unit/tool_upload_json_native.test.ts` (scratch `zzjs`): a sparse, write-only staged file of
64 MiB + 1 is refused `media.too_large` with `{size, max}`, record unchanged (red on the unfixed
code: `media.upload_rejected` — it tried to read); bound edge (= bound read, +1 refused),
whole multi-byte file read, non-UTF-8 / malformed refused, sentence names no path. No parity
fixture involved.
