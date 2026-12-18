# WC-2026-12-18-media-write-unmounted-volume — a media write on an unmounted volume is refused

- **Date:** 2026-12-18 (RC Phase C, sibling of RCZ-175).

## Shape before

A write door created its own folders with a recursive mkdir. On the bare mount point an unmounted
volume leaves, an upload answered success, the file landed on the system disk, and the root no
longer looked empty to the readers that ask whether it is mounted.

## Shape after

- The upload endpoint, the ingest, the derivatives, the vector envelope, the CSV import tool's file
  actions, the media marker store (apply, reconcile, rebuild) and the published-files writers refuse
  with the existing code `media.not_configured` (503, label `error_media_not_configured`; the
  reason and the remedy go to the server log, as for every `operator` code). Nothing is written. No new code, key, marker file or default.
- The judge is `media/type_folders.ts unmountedMediaReason`: the root holds none of the media type
  folders, or the file's own type folder holds none of its quality folders.
- The CSV tool's file LISTING is refused too: it creates the user's import folder.
- An archive restore with media to copy refuses before the ontology and the rows.
- An unpublish keeps its pending entry and is retried: "no file there" on a bare mount point is not
  a withdrawn file.
- The public-tier scan refuses instead of reporting every marker as missing.
- Unchanged: login and its `.publication/auth` markers, the boot pass
  (WC-2026-11-30-media-tree-boot-never-from-nothing), every read of a file, and the
  `DEDALO_DIFFUSION_FILES_ROOT` override outside the media root, which is not judged.

## Compatibility

A media root no installer ever provisioned is refused until it is: run the installer, or create
one type folder and restart.

## Fixture interaction (DEC-14b)

None. Gates: `media_tree_provision_native` "media write doors", `raw_roundtrip_native` (restore),
`rag_image_source`.
