# WC-2026-11-30-counters-media-suspect-held — a suspect media id is held drift, and plausibility is judged per id

- **Date:** 2026-11-30 (RC deep audit 0b8b88f8e0, RCX-097 follow-up to the W6 review of
  c113446074..d7b7e5b5c6).
- **Decision:** the media-counter reconcile (`counters_media`) judges plausibility PER ID, never
  on the section's maximum alone. An id refused as implausible is work the operator still owes,
  so every surface reporting the run says so.
- **Shape before (d7b7e5b5c6):**
  - the scan kept only each section's highest id. One file more than `MEDIA_WITNESS_MAX_JUMP`
    above the allocator floor made the whole section suspect, and the genuine restore gap below it
    was never raised;
  - `counters_media` drift was `raises.length`, so a run whose only finding was a suspect id
    reported drift 0;
  - the post-restore report held only DRY steps with drift. The `counters_status`
    `reconcile_media_counters` widget answered `OK. … nothing to reconcile` and its `extend`
    carried no `suspect`.
- **Shape after:**
  - the scan keeps every distinct id per section. The raise goes to the highest PLAUSIBLE id
    (below INT4, at most `MEDIA_WITNESS_MAX_JUMP` above the floor). The implausible ones form one
    `suspect` line per section: count, highest id, a file naming it. They are never applied;
  - registry drift = `raises.length + suspect.length`. An apply run with suspects reports
    `drift > applied`;
  - `PostRestoreReport.held` = every step with drift left for the operator: a dry step's drift,
    or an apply step whose drift exceeds `applied`. `counters_media` can now appear in `held`;
  - the widget's `extend` gains `suspect: string[]`. Its `msg` is `OK. …` only when there is
    neither a raise nor a suspect, and otherwise names the suspects after `HELD (suspect, not
    applied; verify by hand):`. A run with only suspects begins `NOTHING RAISED`;
  - the media file-name grammar's variable parts have ONE definition (`path.ts`
    `MEDIA_LANG_GRAMMAR = lg-[a-z0-9]+`, `MEDIA_EXTENSION_GRAMMAR = [A-Za-z0-9]+`), read by
    `buildMediaIdentifier` / the subtitles path AND by the reconcile's parser. So an upper-case
    PHP-era extension (`.TIF`) and a digit in a lang are witnesses again, and a media lang
    carrying `_` is refused by the builder (`media.invalid_identifier`). No installed lang has
    one; the `_` is the identifier's field separator.
- **Compatibility:** additive for the widget client (`suspect` is a new `extend` key; `msg` is
  free text). The post-restore report's `held` may list `counters_media`, which it never did
  before.
- **Gates:** `test/unit/media_counter_reconcile_native.test.ts`: builder-derived names for every
  model, lang-suffixed, upper-case extension; a genuine gap plus an outlier, where the plausible
  max is raised and the outlier reported; and the suspect reaching registry drift,
  `runPostRestore` held and the widget msg/extend. TS-native; no oracle fixture involved.
