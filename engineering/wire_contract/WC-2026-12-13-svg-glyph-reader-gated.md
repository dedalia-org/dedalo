# WC-2026-12-13-svg-glyph-reader-gated — an svg glyph resolves only for a reader who may read its record

- **Date:** 2026-12-13 (RC deep delta re-audit RCY-063; the RCX-133 class on its sibling doors).
- **Amends:** WC-2026-11-11-svg-tag-url-full-media-path, sentence "`additional_path` is read
  unscoped by principal (PHP parity …)" — superseded: the path's stem (`image_id`) and folder
  (`additional_path`) are values of the NAMED record, so resolving a locator is a read of it.
- **Shape before:** the tag endpoint asked the record read door (RCX-133), but the LIST read
  (text_area emit → `servedTextPreview` → `renderTagsWithResolvedSvg`) resolved any locator an
  editor typed into a text, for any reader: up to 64 records per text, each `<img src>` carrying
  that record's `image_id` value and `additional_path` folder.
- **Shape after (TS):**
  - `resolveTagLocatorMediaPath(locator, mayRead)` takes the access answer as a REQUIRED
    argument and asks it before any record read; refused → null.
  - ONE reader-scoped answer, `component_text_area/tag_locator_access.ts
    readerTagLocatorAccess(principal, door)` = `authorizeRecordAccess` READ (section floor 1,
    the pair on the locator's component, the record scope), memoized per read. The endpoint and
    every SERVED preview (list value, indexation-grid fragment) use it.
  - `renderTagsWithResolvedSvg(text, gate, memo, options)`: `gate` is
    `{audience:'served', reader}` or `{audience:'published', frontier}` — no render without an
    access answer. The access is asked BEFORE the per-read memo.
  - A glyph whose record the reader may not read renders `src=""` (the tag and its payload stay;
    the served text is the reader's own record's). No principal → every glyph `src=""`.
  - The refusal is a narrowed read: the read door's frontier recorder logs it, and a request
    response carries its `perm.out_of_scope` notice like every other narrowed read.
  - PUBLISHED cells are unchanged: the run's DIFF-C frontier already gates the glyph record
    (RCY-242); a run with no principal / a global-admin run resolves every glyph.
- **Reason:** cross-project disclosure of record values (inventory numbers, folders) through a
  list cell an editor controls.
- **Gate reconciliation:** `test/unit/svg_glyph_reader_gated_native.test.ts` (resolver law, list
  emit root / reader without the pair / no principal, memo never answers for a refused reader);
  the list-read legs of `text_area_svg_tag_path_native` and `text_area_svg_split_origin` now run
  as root (they read without a principal before). No parity fixture renders an svg glyph.

## Addendum 2026-12-13 — published glyphs of unpublished records (owner: "Drop the link", RCY-063)

"PUBLISHED cells are unchanged" no longer holds. A published glyph also needs its record to be
PUBLISHED. An unpublished one renders `src=""` like a frontier refusal, global-admin runs and
runs with no principal included (unless the run skips the publication state check):
WC-2026-12-11-diffusion-hop-target-frontier addendum (4).

## Addendum 2026-12-17 — the per-text bound comes before the gate (RCZ-075)

The reader gate asked every distinct locator of a text BEFORE the 64-per-text bound
(`SVG_TAG_RESOLUTIONS_PER_TEXT`): ~200 record-scope probes per capped text, per list row. Now
only the FIRST 64 distinct locators of a text (document order) are judged and resolved; the rest
render `src=""` unjudged, with the one over-bound warning. Wire change: a locator past the 64th
renders `src=""` even when an earlier text of the same read had resolved it (the bound no longer
depends on the memo — a text renders the same whatever was read before it). Gate:
`test/unit/text_area_svg_tag_path_native.test.ts` G5.
