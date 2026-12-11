# WC-2026-12-11-media-tool-lang-rule — the ontology decides a media tool request's language; the MCP upload answers `notices`

- **Date:** 2026-12-11 (Phase C, workstream C5: RCY-062, RCY-064).
- **Shape before:** every media tool request (`tool_pdf_extractor`, `tool_upload`,
  `tool_media_versions`, `tool_image_rotation`, `tool_posterframe`, `tool_transcription`, the
  acquisition/import tools and MCP `dedalo_upload_media`) took the payload's `lang` as the
  media identity's language whatever the component: the PDF extractor sends `lg-nolan` for a
  non-translatable PDF and looked for `<id>_lg-nolan.pdf` (`media.file_not_found` on the
  shipped `rsc37`); an MCP caller could store a master under any `lg-…` name. A PDF upload's
  transcription went to the ambient data lang's slice, not the PDF's. MCP
  `dedalo_upload_media` answered `{section_tipo, section_id, tipo, files_info,
  derivative_errors, job_id}`.
- **Shape after:** `tool_support.ts mediaToolLang`: non-translatable → no language, the
  payload's `lang` ignored; translatable → the payload's `lang` when it is a project language
  (`DEDALO_PROJECTS_DEFAULT_LANGS`), the request's data lang when absent or `lg-nolan`, and
  `request.invalid_options` for anything else. The upload transcription writes the PDF's own
  language slice. `dedalo_upload_media` also answers `notices: string[]` (a transcription
  that replaced existing text), additive.
- **Reason:** a language the ontology does not give a component names a file nothing reads;
  a transcription into another language's slice overwrites curated text silently.
- **Gate reconciliation:** no parity fixture replays these tool actions with a `lang`; no
  re-harvest. Gates: `media_tool_lang_native` (the rule), `tool_pdf_extractor` (the client's
  exact payload, `lg-nolan`, on the non-translatable test85), `pdf_transcription_native`
  (named-lang slice), `mcp_upload_human_filename_native` (lang ignored, `notices`).
