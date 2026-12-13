# WC-2026-12-11-media-child-output-caps — media helper output is bounded by bytes; past the cap the action answers `media.too_large`

- **Date:** 2026-12-11 (Phase C, workstream C5: RCY-019, RCX-092 — ledgered on review).
- **Shape before:** a media helper's captured stdout (identify, pdfinfo, ffprobe, pdftotext)
  was read whole, whatever its size: a small file expanding to gigabytes of text was held
  in the server's memory. `tool_pdf_extractor` `get_pdf_data` returned `{value,
  render_class}` for any extractable PDF.
- **Shape after:** every 'full' capture through the spawn door (`runBinary`) is bounded by
  BYTES: `DEDALO_MEDIA_CHILD_OUTPUT_MAX_BYTES` (default 4194304 = 4 MiB); the PDF text
  extraction by its own `DEDALO_PDF_TEXT_MAX_BYTES` (default 33554432 = 32 MiB). One byte
  past the cap kills the child and throws `media.too_large` (400, public sentence). Who can
  now answer it: `get_pdf_data` (a PDF whose text passes 32 MiB), an image/pdf/av ingest
  or regenerate whose identify/pdfinfo/ffprobe probe passes 4 MiB (an upload's
  transcription records a failed transcription outcome, not a failed upload), and
  `get_media_streams` (see WC-2026-12-11-media-streams-named-entries). Programs that write
  a file keep a short stderr tail for the error report, never their whole output.
- **Reason:** unbounded child output was a memory-exhaustion door any uploader could open
  (RCY-019 S1).
- **Gate reconciliation:** no parity fixture holds an over-cap answer; no re-harvest.
  Gates: `media_child_output_cap_native` (A: killed past the cap, `media.too_large`;
  B: whole under it; C: tails; E: a small PDF expanding past the PDF text cap, refused).
