# WC-2026-12-11-media-component-hold-all-models — image, svg and 3d writes hold their component; media.build_running reaches them

- **Date:** 2026-12-11 (Phase C, workstream C5: RCX-094).
- **Shape before:** only `component_av` writes took the component claim
  (WC-2026-11-22-av-upload-build-running). An image, svg or 3d upload, version build,
  rotation, Regenerate / update-cache rebuild, delete_quality / delete_version /
  sync_files ran unheld and never answered `media.build_running`. The av upload's
  claim was released when the ingest returned if it started no transcode, before
  the caller's files_info persist.
- **Shape after:** every media model but `component_pdf` holds the component claim
  at the same doors (`withAvComponentClaim` / `holdsComponentClaim`), plus
  tool_image_rotation `apply_rotation` and tool_media_versions `rotate` (both image-only)
  and `build_version` of any image/svg/3d tier. While held, those actions and a
  second upload answer `media.build_running` (409, same code and shape as av). The
  upload door (`ingestAndPersist`) holds the claim through its persist (`holdThroughPersist`, released by `releaseBuildClaim`).
  `component_pdf` is unchanged: its OCR job is superseded by a new master (RCY-216).
- **Reason:** two concurrent ingests of one image/svg/3d component — or an ingest and
  a rebuild — interleaved master moves, derivative builds and files_info write-backs.
- **Gate reconciliation:** no parity fixture records a concurrent media write; no
  re-harvest. Gate: `media_ingest_component_hold_native` (held through the persist;
  second upload and a rebuild door refused; released → both proceed).

## Addendum 2026-12-16 — pdf, the 3D posterframe doors and the record doors (RCZ-032, RCZ-122, RCZ-156, RCZ-138)

- **Shape before:** `component_pdf` took no claim (two concurrent pdf uploads interleaved
  move, web copy, covers and files_info persist). `dd_component_3d_api` `move_file_to_dir`
  / `delete_posterframe` ran unheld. The record doors (delete, data wipe, TM undelete, bulk
  revert) held av components only; an image/svg/3d/pdf ingest's files could be moved
  mid-write. Record delete/wipe left the image SVG envelope live (a re-upload to the
  freed address repointed the old drawing); TM undelete did not restore it.
  `dd_component_av_api` / `dd_component_3d_api` built the identity with `lang: null` and
  section-scoped path options.
- **Shape after:** every media model holds the component claim at every door listed
  above (`holdsComponentClaim` retired). A pdf's live OCR job is not a holder (own tier
  key): a new master still supersedes it (RCY-216). Both 3D posterframe actions answer
  `media.build_running` (409) while the component is held. The record hold covers every
  media component the section declares or the media column keys; the movers refuse any
  media slot they do not hold. The movers retire / restore the image envelope with the
  record's files. The av/3d actions' identity lang is the ontology's (`mediaToolLang`:
  `null` untranslatable, the request's project lang — `options.lang` / `source.lang` —
  translatable, a foreign lang `request.invalid_options`); path options are record-scoped.
- **Gate reconciliation:** no parity fixture records these doors on a held component or a
  translatable av/3d. Gates: `media_ingest_component_hold_native` (pdf leg),
  `av_record_media_hold_native` (image/pdf/3d record hold, image mover + envelope
  retire/restore), `media_action_context_native` (3D doors held; lang legs).

## Addendum 2026-12-17 — the read serves the posterframe the doors write (review of RCZ-138)

- **Shape before:** after RCZ-138 the posterframe doors of a TRANSLATABLE av/3d wrote
  `<id>_<lang>.jpg`, but the section read still emitted `posterframe_url` for the lang-less
  `<id>.jpg` — null after a successful Create posterframe.
- **Shape after:** `posterframe_url` names the file of the lead item's lang (the view
  language's item; `envelopeLang`, the same rule as an image's `base_svg_url`); a
  non-translatable component is unchanged (lang-less).
- **Gate reconciliation:** `media_action_context_native` — the door's identity names a
  `_<lang>` file; planted there, the edit emit's `posterframe_url` points at it (lang-null
  emit mutant red).
