# WC-2026-12-06-indexation-grid-column-gate — an indexation grid shows only the columns the caller may read

- **Date:** 2026-12-06 (RC deep audit — RCX-122; lane W1).
- Code: `src/core/section/indexation_grid.ts` (`GridContext.columnGate`,
  `gridColumnReadable`, `indexationColumnGate`).
- Related: the section read's per-ddo authorization (STEP 11, `ddoIsAuthorized`).

## Shape before

Grid head and non-quote row columns read section_top / indexing-record components with no
per-component grant and followed portal locators into sections the caller could not read.

## Shape after

Every grid column passes `ddoIsAuthorized` at the column's own section, as in the section
read; a column that fails is omitted (not an error). The quoted `text_area`
(`mode:'indexation_list'`) keeps its own quote gate. Portal children inherit their parent's
grant, as in the section read (which does not project-scope portal targets either).

## Keys a client can no longer send (effectively)

None new: a request is answered with fewer columns.

## Gates

`test/unit/indexation_grid_read_door_native.test.ts` (f) — persona PORTAL_DENIED (no grant on
the top portal test6837): no fragments, no test6837 column; control persona has both.
Mutant (gate off) → red.

## Addendum 2026-12-06 — no text_area exemption (review of 6e0dc8f440..02aafadd0f, S3 #2)

The top-level column gate no longer exempts a `component_text_area` in `indexation_list` mode.
The exemption had no leg (the fixture quotes through a portal) and was redundant: a row whose
TAGGED quote (the locator's section + `tag_component_tipo`) is refused is withheld and counted
by `withholdUnquotableRows` before any column is built, on the same pair the column gate would
ask. Any other top-level text_area is a plain column (dropped when unreadable, as in the
section read). A nested quoted text_area keeps its own quote key. Stricter, never looser.

## Addendum 2026-12-06 — the leg (review 4 of ab052a0e6f, S3 #2/#4)

`test/unit/indexation_grid_text_area_column_native.test.ts` builds a top section (scratch
`zzigt`) whose `indexation_list` row map holds a top-level `component_text_area` that is NOT
the row's tagged quote. Two personas differ only on that text_area: control gets the row and
the column; the denied persona gets the row WITHOUT the column, nothing withheld. Mutant
(exemption line restored, measured): the column reaches `textAreaIndexationCell`, whose quote
gate refuses it and withholds the whole row → the denied leg red. So the old exemption did
not widen the door; it withheld a row whose quote the caller may read. Dropping the column is
the section-read answer.

## Addendum 2026-12-24 — a column of any model shows its value (RDA-1351, RDA-1396)

A grid column whose stored item has no `value` key was served blank with no notice (`component_iri`,
`component_geolocation`, `component_info`, `component_external`, `component_inverse`), and a `component_json` cell held
a raw object. These columns now answer what the other flat lists answer (`resolve/relation_list.ts`
`resolveCellItems`), as text cells: the address and its label, one JSON text per item, the widget's live values, the
remote value, the ids of the pointing records. A model with no flat form (one this version does not know) is refused
with `engine.uncovered_scope`; a password column stays redacted. Gate:
`indexation_grid_text_area_column_native`.
