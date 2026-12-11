# WC-2026-12-11-media-rotate-fragment-bounds — rotate/crop payload paths relative; download_fragment refuses master tiers and windows past the end

- **Date:** 2026-12-11 (Phase C, workstream C5: RCX-098, RCX-099, RCY-215 class).
- **Shape before:** `tool_image_rotation apply_rotation` answered `rotated` / `cropped`
  as ABSOLUTE server paths and `errors` with the raw ImageMagick/fs text.
  `dd_component_av_api download_fragment` cut from any quality, masters included,
  with `tc_out_secs` unbounded and the in-point unchecked against the source.
- **Shape after:** `rotated` / `cropped` are media-root-relative (leading slash);
  `errors` are `<tier>: <wire sentence>` lines (`wireLine`). `download_fragment`
  refuses a master tier (`media.invalid_quality`) and an in-point at or past the
  source's probed end, or an unprobeable source (`media.invalid_timecode`); a
  `tc_out_secs` past the end is clamped to it. Success shape unchanged (`data` = the URL).
  A rotated/cropped master tier is backed up to `deleted/` and logged as a
  'NEW VERSION' Activity row (dd42 16) — no wire change.
- **Reason:** absolute paths reach level-2 curators (RCY-215); a level-1 reader could
  copy master tiers and request unbounded cuts per caller-named tag (RCX-099).
- **Gate reconciliation:** no parity fixture records these actions' payloads; no
  re-harvest. Gates: `media_master_rotation_native` (relative `rotated`, master backup,
  one Activity row by the actor), `media_lifecycle_native` (master tier refused,
  in-point past end refused + far out-point clamped, fragments/ bounded to
  FRAGMENT_FOLDER_MAX).
