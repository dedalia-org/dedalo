# WC-2026-12-23-diffusion-handle-parser-record-order — a parser on one handle no longer reorders the linked records

- **Date:** 2026-12-23.
- **Decision:** none (bug fix, found while proving the configuration of tch321 / tch330). Code:
  `src/diffusion/resolve/transform.ts` (`combineParked`).
- **Shape before (PHP):** a parser step with an `id` parks its result; the next id-less step received
  the parked values first and the other handles after them. With `group_by_section_id` the groups
  follow the first value seen, so every record holding the parsed handle moved to the front: two
  bibliographic references, only the second with a URI, published `"BookTwo, p22, https://… | BookOne, n1"`.
  The TS port reproduced it.
- **Shape after (TS):** the combined values follow the order in which the linked records were read:
  `"BookOne, n1 | BookTwo, p22, https://…"`. The order inside one record is unchanged, and a value of
  no known record keeps its place at the front. A chain with no `id` step is unchanged byte for byte.
- **Reason:** the order of a portal is the cataloguer's; a formatting option must not change it.
- **Gate reconciliation:** no harvested element covers it; no fixture edit. Gate:
  `test/unit/diffusion_record_slot_native.test.ts` (`agents_own_parser`, red before).
