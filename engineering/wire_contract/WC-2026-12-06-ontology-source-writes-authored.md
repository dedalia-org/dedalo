# WC-2026-12-06-ontology-source-writes-authored — repair_tlds through the save door; save_order's dd_ontology mirror developer-only, in-transaction, projection-locked

- **Date:** 2026-12-06 (RC deep audit — lane W2: RCX-261, RCX-262).
- Code: `src/core/ontology/tld_repair.ts` (new: `repairOntologyTldRecords`),
  `tools/tool_ontology_parser/server/tool_ontology_parser.ts` (`toolOntologyParserRepairTlds`),
  `src/core/ontology/ontology_write.ts` (`syncOrderToDdOntology` gains `principal`,
  `mirrorOneOrder`), `src/core/ts_object/ts_api.ts` (`saveOrder`, `mirrorOrderToDdOntology`).

## Shape before → after

| Finding | Before | After |
|---|---|---|
| RCX-261 | repair_tlds = `normalizeOntologyTld`: ONE raw psql `UPDATE … jsonb_set` over the section — no TM row, no author, no stamp, no row lock, no projection lock | per record, one transaction: row lock + re-judge (still a misfiled NODE) → `lockOntologyProjection([tld])` → `saveComponentData` (ONT-TLD shape rule, TM row naming the developer, stamps, obligations). Lock order rows → projection (the engine's one order). The IMPORT keeps `normalizeOntologyTld` (a package is its own history) |
| RCX-262 | after COMMIT, any level-2 reorder of `<tld>0` children wrote `dd_ontology.order_number` with a bare autocommit UPDATE, no projection lock | inside save_order's tree transaction, after the sort, under the projection lock of every mirrored tld, ONLY for a developer principal; anyone else's reorder leaves the node `stale` drift for tool_ontology (the projection module's developer-only law) |

Wire: `dd_ts_api.save_order` response unchanged; `dd_ontology.order_number` no longer moves on a
non-developer reorder. tool_ontology_parser `repair_tlds` response unchanged (count of records
rewritten); a per-record failure is reported as `<tld>: ontology7 repair failed` (server log
carries the cause).

## Gates

`test/unit/ontology_tld_native.test.ts` §5b (TM row naming the developer, idempotent, shell
untouched; re-judge under the row lock), `test/unit/ontology_order_mirror_address_native.test.ts`
E (non-developer mirrors nothing) and F (waits on the projection lock),
`tool_lossless_writeback_tripwire` (repair cell re-pointed; RAW 1 → 0, BYPASS 19 → 18).
Mutants red: repair-rejudge, repair-raw, mirror-dev, mirror-lock.
