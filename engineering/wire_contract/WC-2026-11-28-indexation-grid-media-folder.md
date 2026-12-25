# WC-2026-11-28-indexation-grid-media-folder — the indexation grid's media cell names its folder by the writer's rule

- **Date:** 2026-11-28 (RC delta audit, RCD-17 sibling — the grid was the one
  `additional_path` reader the RCD-17 review's character law did not reach).
- **Decision:** engine fix. DEC-12 gate:
  `test/unit/indexation_grid_media_folder_native.test.ts`.
- **Shape before (TS):** `get_indexation_grid` image/pdf/svg/av/3d cells
  (`section/indexation_grid.ts` `mediaCellUrl`) read the `properties.additional_path`
  sibling through the grid's own flat read (`flatSiblingValue`) and only forced
  a leading / stripped a trailing slash. A folder `normalizeAdditionalPath`
  refuses (`" < > & # ? % \`, C0/DEL, NUL, a `.`/`..` segment) was spelled raw
  into the thumb/posterframe URL (`/thumb/R&D/…`, `/thumb/box#2/…` cut at `#`,
  `/thumb/a/../b/…`). And a sibling without an lg-nolan item took the data-lang
  slice (`/spanish`), while the writer reads every item (`/english | spanish`):
  the URL named a folder the ingest never wrote.
- **Shape after (TS):** one door, `gridMediaBucket` (exported), resolves the
  folder through the WRITER's `resolveAdditionalPathOverride` (on the grid's
  memoized record) — so the cell URL and the written file share one folder rule
  — else the `max_items_folder` bucket (unchanged). A refused folder →
  `media.invalid_identifier` logged typed (subsystem `indexation_grid`), that
  CELL's value is `[""]` (the no-media shape), the grid still answers 200 — the
  same degrade as a refused `image_id` stem (WC-2026-11-12-image-id-media-file-stem).
- **Wire-visible:** the `img` cell value only — `""` for a record whose stored
  folder is refused (was a malformed URL); for a lang-tagged-only sibling, the
  writer's folder (was the data-lang slice). Every admitted lg-nolan folder:
  byte-identical URL. No frozen fixture is affected (the golden's `rsc29` has
  no `additional_path`); no re-harvest.
- **Data already written:** nothing rewritten. A PHP-era folder value the law
  refuses shows no grid thumbnail until it is renamed (the media tools already
  refuse to write under it).
- **Gate:** F1 every refused spelling → null + the writer refuses it too
  (counted); F2 admitted folders byte-equal to the writer; F3 lang-tagged
  sibling → the writer folder; F4 empty / '/' / absent sibling and undeclared
  property → `max_items_folder` bucket (numeric-string max); F5 the whole grid
  (`buildIndexationGrid`, zz situation record): refused → `[""]`, admitted →
  `/thumb/photos/1987/<id>.jpg`. RED before on F1 (`/R&D`) and F3 (`/spanish`).
  Mutations red: catch dropped (rethrow), `''` not falling to the bucket,
  numeric-string max dropped, cell `null` check dropped, catch answering `''`,
  grid record not passed to the resolver.

## Addendum 2026-12-24 — a translatable picture is named by its stored item's language (RDA-1395)

**Before:** the cell of a translatable media column was named by the session's data language, whatever was stored: a
picture stored in Spanish gave a user working in English a link to `…_lg-eng.jpg`, which was never written.
**After:** by the language of the stored item, the data language's first when there are several, and with no language
for an item that carries none: the name the ingest writes and the section list reads. A non-translatable column is
unchanged. Gate: `indexation_grid_media_folder_native` F6.
