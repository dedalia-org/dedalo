# WC-2026-12-11-media-failure-lines-wire-safe — media failure lines carry the error sentence; av job `created` paths are media-root-relative

- **Date:** 2026-12-11 (Phase C, workstream C5: RCY-215, RCY-229).
- **Shape before:** the failure lines of ok:true media payloads — tool_upload
  `derivative_errors`, update_cache / regenerate `errors`, the av build job's
  `persist_error`, an audio/video duration line — embedded the exception's raw text
  (fs errors, ImageMagick/ffmpeg stderr, a DedaloError's LOG-only `message`), which
  names absolute server paths. The av transcode job's `created` listed absolute paths.
- **Shape after:** every such line is `<label>: <wire sentence>` (`wireLine`,
  `src/core/media/wire_line.ts`: the label is the caller's — tier, record identifier,
  role — and the sentence is `wireMessage` of the converted error); the raw text goes
  to the server log under the same label. A duration line names the file's basename.
  `created` holds media-root-relative paths (leading slash, the files_info
  `file_path` shape). Field names, types and counts are unchanged.
- **Reason:** these payloads reach ordinary curators (level 2) and a job's owner;
  nothing filters `data` on an ok:true body (SEC-18).
- **Gate reconciliation:** no parity fixture records a failure line or `created`; no
  re-harvest. Gates: `media_wire_line_native` (wireLine; corrupt master → the
  regenerate line; read-only master folder → the per-tier copy line, neither carrying
  the media root), `media_av_build_version_native` (`created` relative, no root in the
  job data), `error_taxonomy_tripwire` A6 (three media exemptions retired).

## Addendum 2026-12-16 — the rest of the class (Phase C2, Z5: RCZ-121, RCZ-126, RCZ-135, RCZ-137, RCZ-272)

- **Shape before:** five more doors still carried raw text or the absolute root: a
  media job frame's `errors` (an untyped worker throw's `.message`: ffmpeg stderr, a
  temp path), an av job's `faststart_error` (the relocation reason: temp path, binary,
  stderr), the pdf transcription outcome lines (extract / save / unexpected failure),
  update_cache's save-door refusal (a DedaloError's log-only `.message`), the media
  maintenance rebuild report and tool_media_versions `regenerate` errors, and
  tool_propagate_component_data's per-row `errors`. tool_media_versions `built`
  (build_version) and `moved` (delete_version / delete_quality) listed absolute paths.
- **Shape after:** every such line is the wire sentence (`wireLine` / `wireMessage` of
  the converted error; raw text to the log). A job frame gets ONE line per untyped
  throw (`internal.*` sentence) and none for the plain abort of a stopped job.
  `faststart_error` is a fixed sentence (`FASTSTART_DEGRADED_SENTENCE`) or null.
  `built` / `moved` are media-root-relative (the `created` shape). A pdf
  transcription whose STORED html exceeds `DEDALO_PDF_TEXT_MAX_BYTES` is refused
  (`failed`, nothing written) — the key now bounds the stored value, not only the
  extracted text. Field names, types and counts are unchanged.
- **Gate reconciliation:** no parity fixture records these lines; no re-harvest.
  Gates: `media_wire_line_native` (job frame, faststart), `propagate_foreign_row_native`
  (a throwing row), `av_component_operations_native` (`moved` relative),
  `pdf_transcription_native` (unreadable master, stored weight),
  `error_taxonomy_tripwire` A5/A6 (four more exemptions retired:
  `src/core/media/file_ops.ts`, `src/core/media/jobs.ts`,
  `src/core/media/tools/versions.ts`, `tools/tool_propagate_component_data/server/index.ts`).
