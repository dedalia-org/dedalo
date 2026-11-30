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
  - the scan holds NUMBERS per section (a `Set<number>`), not a path per id; a sample path is
    kept for each section's max and recovered by one more walk only for another id a verdict
    reports;
  - `applied` counts only the raises whose upsert RESOLVED AND WROTE (a new `raised` list; a
    section no longer countable at apply time writes nothing). A raise whose upsert throws or
    writes nothing stays OWED (still in `raises`) and is named in a new `failed` list;
  - the walk FAILS CLOSED: a directory under a type folder it cannot read is a `skipped` line
    (`media tree <dir> (<code>): unreadable …`), counted as drift, never an empty tree. A type
    folder that does not exist at all is not unreadable, but only while a SIBLING type folder
    is there. The root itself yields one skipped line and nothing judged when it is:
    - not stat-able: `media tree . (<code>: the media root cannot be read)`, `<code>` being
      the stat error code as raised (ENOENT for a missing root, EACCES, ELOOP, EIO…;
      `unknown` when none);
    - not a directory: `media tree . (ENOTDIR: the media root is not a directory)`;
    - a directory holding NONE of the managed type folders — the bare mount point an
      unmounted Linux volume leaves, or Docker's auto-created bind source:
      `media tree . (EMPTY: no managed media type folder under the media root — an unmounted
      volume?)`. A fresh install that stored no media yet reads the same (unjudgeable, never
      clean). A wrong volume mounted with type folders in it is NOT caught — its files are
      the evidence;
  - registry drift = `raises.length + suspect.length + skipped.length` (`skipped` = sections
    the run could not judge). An apply run that leaves anything owed reports `drift > applied`;
  - `PostRestoreReport.held` is GENERIC: every step with drift left for the operator — a dry
    step's drift, or ANY apply step whose drift exceeds `applied`. Besides `counters_media`
    (suspect, failed or unjudgeable sections), that newly includes `media_index` (a deferred
    fence: drift > 0, applied 0) and `media_copy` (a failed or unreachable copy-mode host);
  - the widget's `extend` gains `suspect: string[]`, `failed: string[]` and `applied_count`
    (the existing `applied` stays the apply flag). Its `msg` is `OK. …` only when there is no
    raise, suspect or unjudgeable section. Otherwise an apply run begins `RAISED <applied> of
    <owed> counter(s)` and lists under it ONLY the raises that wrote, and the msg names suspects after `HELD (suspect, not applied; verify by
    hand):`, failed raises after `FAILED (raise not written; still owed):` and unjudgeable
    sections after `SKIPPED (could not judge):`;
  - the media file-name grammar's variable parts have ONE definition (`path.ts`
    `MEDIA_LANG_GRAMMAR = lg-[a-z0-9]+`, `MEDIA_EXTENSION_GRAMMAR = [A-Za-z0-9]+`), read by
    `buildMediaIdentifier` / the subtitles path AND by the reconcile's parser. So an upper-case
    PHP-era extension (`.TIF`) and a digit in a lang are witnesses again, and a media lang
    carrying `_` is refused by the builder (`media.invalid_identifier`). No installed lang has
    one; the `_` is the identifier's field separator.
- **Compatibility:** additive for the widget client (`suspect`, `failed`, `applied_count` are
  new `extend` keys; `msg` is free text). The post-restore report's `held` may now list ANY apply
  step that left drift: `counters_media`, `media_index`, `media_copy`. Before, it listed only dry
  steps.
- **Gates:** `test/unit/media_counter_reconcile_native.test.ts`: builder-derived names for every
  model, lang-suffixed, upper-case extension; a genuine gap plus an outlier, where the plausible
  max is raised and the outlier reported; and the suspect reaching registry drift,
  `runPostRestore` held and the widget msg/extend. Also: an injected upsert failure (a trigger on
  the suite matrix_counter) leaves the raise owed and the step held; an injected judge failure
  (a resolver spy) is `skipped`, counted as drift and held; a non-counter apply step (`media_index`,
  run spied) with drift 3 / applied 1 is held and with 2 / 2 is not; every apply leg asserts no
  other counter moved (snapshot diff), and every apply over the SUITE root is preceded by a dry
  run proving the root's drift is the gate's own (else it fails before applying). Also: the
  widget, apply with a failed raise (`RAISED 0 of 1`, the raise only under FAILED,
  `applied_count` 0) and dry with a skipped section (never `OK`); drift attributed exactly
  (drift 1 / applied 0); an unreadable directory (chmod 000) skipped and named, with its
  readable control; a section uncountable at apply never counted applied; an unreadable TYPE
  folder (EACCES) and a subfolder vanishing mid-walk (ENOENT) skipped; a missing and a
  non-directory media root skipped (resolver spied, as an unarmed install returns the path
  unchecked); a PRESENT EMPTY root skipped (EMPTY) with its control (one type folder present
  is clean), mutant (all-absent check removed) red; a root whose parent cannot be searched
  (EACCES) skipped with its code. The chmod legs skip under uid 0, which ignores mode bits. Builder-derived names cover every media model (derived,
  floored at 5) × {none, lg-spa, lg-x1}; the subtitles path refuses a lang with `_`. TS-native;
  no oracle fixture involved.
