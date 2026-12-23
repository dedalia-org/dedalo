# WC-2026-12-17-emission-weight — every emitted item is charged by its weight; a backlink scan before it runs

- **Date:** 2026-12-17 (RC deep audit Phase C2 — lane Z3: RCZ-001 / RCZ-005 remainder, owner ruling 2026-12-17).
- Code: `src/core/resolve/emission_budget.ts` (`chargeEmissionWeight`, `estimatedJsonBytes`,
  `emissionBytesPerUnit`); `src/core/resolve/component_data.ts` `armEmissionBudget` (the armed
  `push` charges); `src/core/components/component_inverse/emit.ts` `boundedInverseEntries`
  (`INVERSE_SCAN_UNITS`). Config key `SERVER_REQUEST_EMIT_BYTES_PER_UNIT`
  (`src/config/catalog/server.ts`).
- Related: WC-2026-12-06-emission-budget (the item COUNT), WC-2026-12-16-client-column-identity
  (one column per identity).

## Shape before

A response was bounded in item COUNT (200 000), not in WEIGHT. Distinct heavy columns (a
1 MB transcript, a select's whole datalist, a 500-locator backlink page) times rows stayed
far under the count while the body grew to gigabytes, and every backlink scan ran for free.

## Shape after

Each item entering a response is charged to the request work budget
(`SERVER_REQUEST_WORK_UNITS`) at `ceil(estimated JSON bytes / SERVER_REQUEST_EMIT_BYTES_PER_UNIT)`
units, at least 1, at site `emission.weight`. A bounded backlink scan is charged
`INVERSE_SCAN_UNITS` (3) before its statements run, at site `inverse.scan`. Past the budget the
read fails `request.budget_exceeded` (bound `work`, hint naming `SERVER_REQUEST_WORK_UNITS`)
WHILE it is emitted; nothing partial is served. The data items of one response therefore weigh
at most `SERVER_REQUEST_WORK_UNITS × SERVER_REQUEST_EMIT_BYTES_PER_UNIT` bytes. The weight is the
UTF-8 size of values and keys plus JSON punctuation. JSON escapes, the context and the envelope
are not counted: it is a weight, not a wire size. An item is weighed only up to the remaining
budget (a refusal costs the remainder, not the item). Outside a request budget (diffusion, a
background export, RAG embedding) nothing is charged and no item is walked.

## Default — owner ruling 2026-12-17: 128

`SERVER_REQUEST_EMIT_BYTES_PER_UNIT` defaults to **128** (owner ruling 2026-12-17; Z3 had proposed
64). At the default 1,000,000-unit budget, the data items of one response weigh at most about
128 MB. Derivation from the per-request budget, on measurements of a copy of a real installation
(units at 128):

| Read | Weight | Units | Share |
|---|---|---|---|
| edit, one record | 0.2–0.5 MB | ≤ ~800 | < 0.1% |
| list, 1000 rows | 1.3–9 MB | ≤ ~76 000 | ≤ 8% |
| list, 1000 rows × every column (57- / 145-column sections) | 21–32 MB | ≤ ~265 000 | ≤ 27% |

The widest legitimate read passes with ~3.7× headroom. A read that multiplies distinct heavy
columns is refused before it passes ~128 MB.

## Keys a client can no longer send (effectively)

A read whose data items weigh more than the budget buys (above).

## Gates

`test/unit/request_inner_fanout_native.test.ts` — RCZ-001/005 weight describe (a scratch test3
record, 4 text_areas × 256 KB): the estimate is the JSON size within 2%; a read is charged at least
its bytes / bytes-per-unit (1 column costs under half of 4); at half the full charge the 4-column
read is refused at `emission.weight`, having charged under 90% of the full read (refused as the
items enter, never after the build), while 1 column passes; a backlink scan under
`INVERSE_SCAN_UNITS` is refused before `findInverseReferenceLocatorsBounded` runs.
`test/unit/request_budget_native.test.ts` — census rows for both sites. Mutants (measured): no
weight charge → 2 red; no scan pre-charge → 1 red; estimator ignoring string length → 2 red;
walk stopped at 0 bytes → 2 red.

**Fixture interaction (DEC-14b):** none. Every frozen read is far under the budget; no re-harvest.

## Addendum 2026-12-23 — what a read LOADS, and the builders outside EmissionContext (RDA-028, RDA-042, RDA-044)

Same budget, same rate, no new limit or key.

- **Loaded records are charged** (site `hydration.weight`, `resolve/emission_budget.ts`): the page's
  own rows (`section/read_source.ts`), the relation targets a page prefetches
  (`section/record_loader.ts`), the hits of a relation-list grid, the exact pairs of the indexation
  grid, and every record read alone and kept for the read (`db/record_memo.ts`). A batch is weighed
  in the database and loaded in one statement (`db/weighed_rows.ts`): past the budget its jsonb
  columns come back NULL, so a refused page is never in memory. A batch the read NEEDS refuses
  (`request.budget_exceeded`); a prefetch, which is a guess, is skipped and its records are read
  when a cell asks for them. A Time Machine page is charged right AFTER its one bounded statement.
- **Every row a response builder pushes is weighed** (`pushWeighed`): `read_raw` (its three types),
  `get_indexation_grid` (head and rows), the relation-list grid and the related-sections rows.
- **Indexation grid**: a tagged fragment is cut and sanitized once per (text, tag) and shared by the
  rows quoting it. Same bytes on the wire.
- **Consequence:** loaded and emitted bytes share the ~128 MB. A 1000-row page whose records average
  more than ~128 KB each is now refused even through one light column.
- **Outside a request** (diffusion, background export, embedding jobs): nothing is weighed.
- **Gates:** `request_inner_fanout_native` (light column over heavy records: charged, refused with no
  record brought over; memo charged once; prefetch skipped; read_raw's three types),
  `indexation_grid_av_native` (30 nested tags over 100 KB: charged, refused while built),
  `indexation_grid_text_prepared_native` 2b, `related_feed_bounded_native` B, `tm_emit_hooks_native`.
  Red on the previous source of each file.

## Addendum 2026-12-23 (2) — a page loads only the columns its cells show; index scans are charged

- **Columns.** The page's own rows load, and pay for, the jsonb columns of the direct cells plus `relation` and `data`
  (`section/page_columns.ts`). A page with a media, info or external cell, or a breadcrumb of its rows, loads whole
  records, because those cells may read any component. A column not loaded is never read as empty: it throws
  (`db/partial_record.ts`), and the read memo loads it for who needs it, charged then.
- The jsonb column is the unit. A list that shows a title still loads the transcriptions kept in the same column
  (`string`), so the addendum above still holds for those lists.
- **Index scans.** A `component_relation_index` window is charged `INVERSE_SCAN_UNITS` before it runs: a cell or an edit
  page at `relation_index.scan`, a flat grid cell at `relation_index.cell_scan`. An export is not charged there.
- **Children.** `component_relation_children` is charged 1 unit per 64 siblings at `children.sibling_set`: a page needs
  the order of the whole set (RDA-168).
- **Measured** on the suite database, lists of up to 1000 rows, units of 1,000,000 (records loaded / whole read):

| Section | Rows | Before | After |
|---|---|---|---|
| rsc0 | 1000 | 35,968 / 85,257 | 26,637 / 75,926 |
| dd0 | 1000 | 35,362 / 82,084 | 26,078 / 72,800 |
| es1 | 1000 | 33,780 / 76,757 | unchanged (whole records) |
| lg1 | 1000 | 11,977 / 25,105 | 8,337 / 21,465 |
| dd1324 | 40 | 6,624 / 7,682 | 1,274 / 2,332 |

- **Gates:** `prefetch_bounds_native` (columns, guard, memo), `relation_index_hub_bounded_native` C,
  `ts_node_children_affordance_bound_native`, `request_budget_native` (site census).

## Addendum 2026-12-23 (3) — the doors that read no section page are charged too (RDA-579)

- **What:** `get_data`, `resolve_data`, the echo of a save, the component reads of an export and the related records
  (`related_search`) loaded whole records without charging them: only a section page opened the read memo that
  charges. Each now opens it, so a record is charged once at `hydration.weight`, and the rows of a related-records
  page are weighed in the database before they are loaded.
- **Refusal:** `request.budget_exceeded`, as on a page. The echo of a save never refuses: the save is done, and an
  echo that fails is left out as before.
- **Not charged:** a record read outside a read memo (a write re-reading its own record).
- **Gate:** `request_inner_fanout_native` ('the doors that read no section page charge what they load too').
