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
