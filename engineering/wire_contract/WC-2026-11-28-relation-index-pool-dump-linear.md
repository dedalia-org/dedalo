# WC-2026-11-28-relation-index-pool-dump-linear — relation_index get_data emits each pool record once

- **Date:** 2026-11-28 (RC delta audit RCD-01, S1).
- **Decision:** DEC-02 / DEC-12 (parity gate + native twin in the same commit). No owner
  decision needed: client-neutral; the change is availability (a reader could stall the process).

## Shape before (PHP)

`component_relation_index_json`, config-less index (`hierarchy40`): the per-locator loop called
`get_json` on the SAME cached related_list section instance, whose record pool only grew, so
locator pass *i* re-emitted the related_list children of EVERY pool record so far. Frozen store,
`get_data hierarchy40 @ cult1/1` (3 columns rsc349/rsc140/rsc224 on rsc205):

- limit 2, offset 0 → 16 items: index item + passes `[1, 37]`, `[1, 37, 42]` (1 = the
  representative record);
- limit 3, offset 2 → 19 items: index item + passes `[44]`, `[44, 69]`, `[44, 69, 74]`.

With N up to `CLIENT_MAX_LIMIT` (1000) that is ≈ N²/2 × columns items — 1000 pointers × 3
columns ≈ 1.5M DataItems, hundreds of MB of JSON: one authenticated read stalled or OOM'd the
single Bun process for every user. TS reproduced it verbatim (`relation_index.ts`
`readRelationIndexData`).

## Shape after (TS)

`[index item, each pool record's related_list children ONCE]` — exactly PHP's LAST pass. Pool
order unchanged: (offset 0 only) each pointing section's representative record, then the page
hits in section_id order; a representative that is also a hit is emitted once. The index item's
`entries`, `pagination {total, limit, offset}`, and the context (column ddo map, cell contexts,
already deduplicated by WC-2026-11-11-relation-index-related-list-context) are unchanged.
Frozen cases above: 10 + 10 items. Emission is O(N × columns). The own-`request_config`
strategy and the edit-path `emitRelationIndexData` never had the re-dump and are untouched.

## Reason

The client (`component_relation_index` is a pure alias of `component_portal`) selects data by
`datum.data.filter(tipo, section_tipo, section_id)` → `select_by_caller_chain` (first / chain
match), and the section record's cells by lookup — never by position or count. The earlier
passes were identical repeats no consumer read.

## Gate reconciliation

- `test/parity/relation_index_get_data_differential.test.ts` — the PHP side is collapsed to its
  last pass by `collapseRelationIndexPoolDump` (`test/parity/normalize.ts`), which PROVES the
  dropped head is a pool dump (successive prefixes of the last pass, non-decreasing, last pass
  duplicate-free) or throws; raw/collapsed lengths pinned (16→10, 19→10); positional equality
  kept. Fixture NOT edited; NO re-harvest (WC-001 pattern).
- `test/parity/relation_inverse_differential.test.ts` §1024 — same projection; stays banked red
  (corpus absence, `engineering/parity_baseline.json`).
- Native twin: `test/unit/relation_index_get_data_linear_native.test.ts` — builds dd96 pointers on
  the suite DB (test3 → test25; a second pointing section test1068), pins items = index + one
  cell per pool record (representative + hits; offset > 0 without it; seed/hit overlap once),
  pagination unchanged, 300 pointers through the `get_data` door, and a counting `emitDdo`
  (calls = pool size; quadratic ≈ 45.5k).
