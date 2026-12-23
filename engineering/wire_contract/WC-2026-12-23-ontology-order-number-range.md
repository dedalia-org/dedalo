# WC-2026-12-23-ontology-order-number-range — an ontology order the column cannot hold is dropped and named, never an untyped failure

- **Date:** 2026-12-23 (RC deep re-audit RDA-675 / RDA-774).
- **Code:** `src/core/db/dd_ontology.ts` (`projectableOrder`), `src/core/ontology/parser.ts`,
  `src/core/ontology/ontology_write.ts`, `src/core/ontology/ontology_state.ts`.

CLASS: `dd_ontology.order_number` is `numeric(4,0)`; a record whose Order is above 9999 raised 22003.

| Site | Before | After |
|---|---|---|
| `tool_ontology` batch, `regenerate_ontologies`, ontology update | the whole batch or TLD failed as `internal.unexpected` | the node is projected with no order; the rest of the batch goes on |
| `state.invalidReferenceRecords[].column` | `parent`, `model_tipo`, `relations`, `properties` | may also be `order_number` (`value` = the stored order) |
| a direct write of such an order | 22003 | `ontology.invalid_node`, constraint `order_range` |

- **Gates:** `test/unit/ontology_state_identifier_grammar_native.test.ts`.
- **Fixture interaction:** none.
