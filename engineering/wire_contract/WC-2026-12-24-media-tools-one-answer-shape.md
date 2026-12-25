# WC-2026-12-24-media-tools-one-answer-shape — `update_cache` always answers every key; a JSON upload refuses the options it cannot honour

- **Date:** 2026-12-24 (RC deep audit, Phase C2, second fix wave: RDA-1305, RDA-1161; fifth wave:
  RDA-1304).
- Code: `tools/tool_update_cache/server/index.ts` (`UpdateCacheResult`, `NOTHING_REGENERATED`),
  `tools/tool_upload/server/index.ts` (`processUploaded`).

## Shape before (previous TS)

- `tool_update_cache.update_cache` with a selection the server skips whole (only derived components)
  answered without `companion_errors`, `transcriptions_filled`, `transcriptions_kept`,
  `transcriptions_no_text`, `transcriptions_locked` and `transcription_errors`.
- `tool_upload.process_uploaded_file` into a `component_json` ignored `process_options`: `ocr: true` or
  an unknown key answered `ok: true` and replaced the value.
- `update_cache` counted a PDF transcription another session held in `transcriptions_locked` and named it
  nowhere.

## Shape after (TS)

- `update_cache` answers the same keys whatever the run did; the counters of a run that did nothing are 0.
- A `component_json` target judges `process_options` as every other target does: `ocr: true` or an
  unknown key is `request.invalid_options`, before the staged file is read. `{ ocr: false, ocr_lang: null }`,
  what the upload panel sends, passes.
- A held transcription is also a line of `errors`, `<component tipo>#<section_id>: …`, at most 100 of the
  kind (WC-2026-12-23-sweep-report-lines-bounded). It stays out of `transcription_errors` and `locked`.

## Reason

A caller that reads a counter must not find it missing on one path only, and an option that cannot work is
refused, never ignored.

## Gate reconciliation

No parity fixture. `relation_children_write_through_native` (the keys equal the ones the reference page
lists), `tool_upload_json_native` (the refusals, the staged file and the value kept),
`pdf_transcription_native` (the held transcription is named).
