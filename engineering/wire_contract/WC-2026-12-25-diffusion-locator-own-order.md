# WC-2026-12-25-diffusion-locator-own-order — `parser_locator::get_locator` sorts inverse references only

- **Date:** 2026-12-25.
- **Decision:** owner request (publication equal to the v6 one for numisdata29). Code:
  `src/diffusion/resolve/rewriters.ts` (`getLocatorFn`).
- **Shape before (PHP):** v6 grouped by section only the list of records that point here
  (`relation_list`); the children of a term went out by their order value. TS before this entry sorted
  every reference list by section, so a child of another section went to the end.
- **Shape after (TS):** `relation_list` and `component_relation_index` are sorted by section; stored
  references and children keep their own order.
- **Reason:** the sort replaced an order set by the cataloguer.
- **Gate reconciliation:** no fixture edit. Gate: `test/unit/diffusion_ddo_hop_native.test.ts`
  (`own_order`).
