# WC-2026-12-06-prefetch-bounds — a section read prefetches only the displayed columns' targets, bounded per read and per insert

- **Date:** 2026-12-06 (RC deep audit — RCX-273; lane W1).
- Code: `src/core/section/record_loader.ts` (`pagePrefetchLocators`, `prefetchLocatorBudget`,
  `seedChunk`, `RECORD_CACHE_LIMIT`), `src/core/section/read.ts` readSectionRowsEmission.

## Shape before

The page prefetch took the first 30 locators of EVERY relation key of every row — whether or
not a column displayed it — and read them all; the 8000-record cache bound was checked once
before inserting a batch of any size.

## Shape after

Only the relation keys of the gated map's DIRECT columns (parent `self` / the caller — the
emitRow predicate) are prefetched, at most 30 per key and 8000 per read. A batch is read and
seeded in chunks of at most 8000 ids, and the cache never exceeds 8000 after an insert. What
is not prefetched lazy-loads through the same cache: the response is byte-identical. No wire
change.

## Keys a client can no longer send

None.

## Gates

`test/unit/prefetch_bounds_native.test.ts` (zzpft situation; spy on
`readMatrixRecordBatch`): a [K] read prefetches nothing from T; a [P] read prefetches P's
targets only, never Q's; budget lowered to 2 → ≤ 2 prefetched, output identical; a prefetch
of limit+5 targets reads in chunks ≤ limit and leaves the cache within it.

## Addendum 2026-12-06 — keyed by the column's DATA tipo (review of 6e0dc8f440..02aafadd0f, S3 #3)

A direct column is keyed by `resolveDataTipo(ddo.tipo)`, not `ddo.tipo`: an alias column's
locators live under its target's slot (as `emitDdoData` reads them), so keying by the alias
tipo lost its batch (each locator lazy-loaded — the N+1 back). Gate: prefetch_bounds_native
"an ALIAS column of P prefetches P's targets"; mutant (ddo.tipo) → red.

## Addendum 2026-12-23 — a cell's own page, and the request budget (RDA-042)

A column's targets are prefetched up to that column's own page (`ddo.limit`, at most the list
page), not all the row stores: the rest were loaded and never read. The batch is charged to the
request budget; one the budget cannot buy is skipped, never refused
(WC-2026-12-17-emission-weight, addendum 2026-12-23). Output unchanged.
