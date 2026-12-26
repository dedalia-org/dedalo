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

## Addendum 2026-12-17 — a fragment's tag_id is an index tag number (RCZ-033)

- **Shape before:** `download_fragment` accepted any `tag_id` matching `[A-Za-z0-9_-]{1,64}`
  and wrote it into `fragment_<identifier>_<tag_id>.<ext>`; Rule B reads a filename's last
  two `_` tokens as `{section_tipo}_{section_id}`, so a level-1 reader's tag `test3_1`
  named a file Rule B served to anyone once test3/1 was published.
- **Shape after:** `tag_id` is digits (1–18) — what every index tag carries; anything else
  answers `media.invalid_identifier` ("invalid tag_id — it is an index tag number"), and
  `fragmentFileName` refuses any name the media grammar parses to a record (`stemRecord`).
- **Gate reconciliation:** no parity fixture. `media_fragment_name_native` (refused tags;
  accepted tags never capture a tipo under MEDIA_FILENAME_GRAMMAR; the old grammar's
  mutant red). `media_lifecycle_native` (tag '17') unchanged, green.

## Addendum 2026-12-17 — the span is the record's index tag; fragments/ is a byte budget (RCZ-123, owner ruling 2026-12-17)

- **Shape before:** `download_fragment` cut `options.tc_in_secs` … `options.tc_out_secs` —
  the CALLER's seconds — and used `source.tag_id` only as a file name. A level-1 reader
  looping tags 1…64 with `tc 0…1e9` left 64 full-length served copies in every AV bucket
  (the folder bound was a file COUNT).
- **Shape after:** `options.tc_in_secs` / `options.tc_out_secs` are not read. `source.tag_id`
  is resolved against the index of the AV's transcription — the record's
  component_text_area whose ontology `relations` name that component_av; its text in
  `source.lang` first, then `lg-nolan`, then any lang — and the seconds are that tag's,
  computed exactly as the indexation grid row shows them (`fragmentFromTag` +
  `optimizeTcIn(…, 0)` / `optimizeTcOut(…, 100)`). A tag the record does not hold, or one
  whose time codes give no positive span, answers `media.invalid_timecode` (400) naming
  the tag. Each `fragments/` folder holds at most `DEDALO_AV_FRAGMENT_CACHE_BYTES`
  (catalog key, default 2 GiB) and FRAGMENT_FOLDER_MAX files; the oldest go first, the
  fragment just cut always stays. The client (`component_av.js download_av_fragment`)
  stops sending the two seconds. Success shape unchanged.
- **Reason:** the archive, not the request, decides what a fragment is: the set of names
  is the record's index entries and each clip is the excerpt its row shows; the cache is
  bounded by the disk it can take, not by how many names fit.
- **Gate reconciliation:** no parity fixture. `media_fragment_cut_native` (built zz
  situation: section + 2 AVs + their related transcriptions): the tag resolves to the
  grid's seconds; an absent tag, another AV's tag and an out-of-order tag refused before
  any spawn; ffmpeg handed the tag's in-point/length; source clamp; byte budget (oldest
  evicted, the cut kept even alone over budget), count bound, catalog default. Mutants
  (fixed caller-like span, any text_area, no budget, no count, keep uncounted, no range
  check) each red. The cut legs moved there from `media_lifecycle_native`.


## Addendum 2026-12-17 — download_fragment reads the grid row's own text, readable transcriptions only (review of 1fc61a2df7)

- **Shape before:** (as of the RCZ-123 addendum) the tag was looked up in any lang of any
  related transcription: `source.lang` first, then `lg-nolan`, then any other lang.
- **Shape after:** the text consulted is the ONE the grid row shows for `source.lang`
  (indexation_grid.ts `langDataFor`: that lang, DATA_LANG_DEFAULT, `lg-nolan`, the project
  langs — the first non-empty slice). Only a transcription the CALLER may read on the record
  is consulted (component level ≥ 1, `getRecordComponentPermission` with the request's
  principal); an unreadable one answers exactly as one without the tag. A tag two
  transcriptions place at different spans is refused `media.invalid_timecode`. The prune
  never evicts another cut in progress (a fresh atomic temp); a day-old temp is debris.
- **Reason:** the clip must be the excerpt the clicked row shows, and the verdict must say
  nothing about text the caller cannot read.
- **Gate reconciliation:** `media_fragment_cut_native` legs: lang choice (a translatable
  transcription, the request lang vs the DATA_LANG_DEFAULT fallback), read law (core), the
  handler binding (the request's OWN principal object and the record's section/id reach the
  permission law), ambiguity, the virtual-section owner branch, temps in progress. Mutants
  in the commit bodies.

## Addendum 2026-12-17 — get_indexation_grid: the download buttons drop tc_in_secs / tc_out_secs (review of 1fc61a2df7)

- **Shape before:** the grid's two `download_av_fragment` button actions carried
  `options.tc_in_secs` / `tc_out_secs`.
- **Shape after:** they do not (dead since the server cuts the tag's span);
  `open_av_player` keeps them (it seeks the player).
- **Reason:** a wire field the server ignores invites a reader to believe it matters.
- **Gate reconciliation:** golden `test/unit/fixtures/indexation_grid_native/av_grid.golden.json`
  updated in the same commit (`indexation_grid_av_native` red on the old golden).

## Addendum 2026-12-17 — a cut file is named by its content (review of 74bf4ef1ea)

- **Shape before:** `fragment_<identifier>_<tag_id>.<ext>` for every cut of a tag, so two
  concurrent cuts of different content (another span — it follows the caller's lang and
  readable transcriptions — or watermarked vs plain) wrote one path and one caller could be
  handed the other's file.
- **Shape after:** `fragment_<identifier>_<tag_id>_<in ms>-<out ms>[_wm].<ext>` (the span as
  cut, clamped to the source). The answer is still the URL of the file just cut. The name
  still never parses to a record (`stemRecord` null — RCZ-033).
- **Reason:** a shared name for different content is a cross-request leak.
- **Gate reconciliation:** `media_fragment_cut_native` "a cut file is named by its content"
  + the real-cut legs assert the name (span-less location / no `_wm` mutants red).

## Addendum 2026-12-23 — refusals keep their code; a watermark needs a picture; a rotation is all or none (RDA-264/266/280)

- **Shape before:** every refusal of `download_fragment` but `rate.limited` reached the client as
  500 `media.action_failed`, the codes promised above included. A watermarked cut of an audio-only
  recording spent the cut and then failed the same way. A rotation or crop that could not rewrite
  one master (a layered PSD, a multi-page TIFF) rewrote the other tiers and reported a line.
- **Shape after:** a refusal whose code is public on the wire (`media.invalid_timecode`,
  `media.invalid_quality`, …) keeps it; an audio-only recording with `watermark: true` is refused
  before the cut with `media.unsupported_operation`; a rotation that cannot rewrite every master
  changes no file and answers `media.operation_failed` with a sentence naming the file.
- **Reason:** a caller cannot act on "the server failed" when the tag is wrong; masters that
  disagree undo the rotation on the next rebuild.
- **Gate reconciliation:** `av_component_operations_native`, `media_fragment_cut_native`,
  `media_master_rotation_native`.
