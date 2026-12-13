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
