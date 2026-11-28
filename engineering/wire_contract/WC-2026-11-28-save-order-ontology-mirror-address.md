# WC-2026-11-28-save-order-ontology-mirror-address — save_order mirrors order into dd_ontology only for governed `<tld>0` records

- **Date:** 2026-11-28 (RC delta audit RCD-43, S3).
- **Decision:** DEC-12 (gated: `test/unit/ontology_order_mirror_address_native.test.ts`
  on scratch `zzomx` dd_ontology rows; existing leg in `test/unit/dd_ontology_write.test.ts`).
- **Shape before (TS):** after a committed `dd_ts_api` `save_order`, the post-commit
  mirror `syncOrderToDdOntology` (`src/core/ontology/ontology_write.ts`) keyed each child
  and the parent by the COMPOSED term-id `<tld of section_tipo><section_id>`
  (`getTermIdFromLocator`) for ANY section. A thesaurus record `es1/3` composes `es3`,
  an ontology node tipo; the vendored `es0/3`, `es0/5` nodes have dd_ontology parent
  `es1`, which the thesaurus root `es1/1` also composes. Reordering the Spain root's
  children therefore overwrote those ontology nodes' `order_number` (until the next
  re-projection of the tld).
- **Shape after (TS):** the mirror uses the projection addressing rule (INV-A,
  `section_record/ontology_projection.ts` `ontologyNodeAddress`): only a governed record
  `<tld>0/<id>` (positive id) names the node `<tld><id>`. A parent or child outside a
  `<tld>0` section mirrors nothing. The `save_order` response is unchanged; only which
  `dd_ontology` rows a reorder touches. Ontology-tree reorders (children `<tld>0/<id>`
  under a `<tld>0/<id>` parent) mirror exactly as before. Not mirrored, as before: a
  parent `<tld>0/0` (the root node has no source record) and a parent in `ontology35`
  (those nodes' dd_ontology parent is null, so no row ever matched).
- **Reason:** a node's address comes from its record's address, never from a string
  that another section's id happens to compose.
- **Gate reconciliation:** no parity gate replays `save_order`; no fixture change.
  `dd_ontology_write.test.ts`'s mirror leg used parent `zzt0/0` (no such governed
  record); it now uses `zzt0/1`.
