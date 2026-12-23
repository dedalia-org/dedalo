# WC-2026-12-23-media-folder-lock-and-original-rotate — a media folder value is locked while files exist, and the original is never "rotated"

- **Date:** 2026-12-23 (RC deep audit, Phase C2 session 3: RDA-686, RDA-731, RDA-706, RDA-733).
- Code: `src/core/media/stem_rules.ts`, `src/core/media/image_id_siblings.ts`,
  `src/core/media/tools/versions.ts` (`rotateVersionCore`), `src/core/media/repair.ts`,
  `src/core/media/pdf_rework.ts`, `src/core/media/rich_text_image_reconcile.ts`.

## Shape before (previous TS)

1. Changing the value named by a media component's `additional_path` was refused
   (`media.stem_locked`) only when an image also declared `image_id`. For an av, pdf, 3d, svg or plain
   image component it was saved, and the record lost sight of its files.
2. `tool_media_versions.rotate` on `original` answered `ok: true` and changed nothing.
3. A regeneration with `delete_normalized_files` replaced an OCR PDF by the plain original, unsaid.
4. `web_image_exposure` answered `drift: 0` when it could not list the folder.

## Shape after (TS)

1. The same `media.stem_locked`, for every media component, while it has files in the current folder.
   Deleting or emptying the record is not refused: its files leave with it.
2. `media.unsupported_operation` (400) with a public sentence; a rotation that rewrote no file is
   `tool.action_failed`. The panel shows no rotate button on the original.
3. One `errors` line per record, the one build version already gave.
4. `drift` is at least 1 and `detail.unreadable` names the folder.

## Reason

Files are never moved to follow a value, so a changed folder is a lost recording. An answer of
success over nothing done sends the archivist away from the problem.

## Gate reconciliation

`media_bucket_save_law_native`, `media_tools`, `media_pdf_rendition_source_native`,
`rich_text_image_reconcile`. No parity fixture.
