# WC-2026-12-24-diffusion-filter-unpublishable-relatives — a column declaring `filter_unpublishable` also drops unpublished parents and children

- **Date:** 2026-12-24.
- **Decision:** owner request (publication equal to the v6 one for numisdata29). Code:
  `src/diffusion/resolve/resolver.ts` (`keepsUnpublishable`).
- **Shape before (PHP):** v6 `diffusion_sql::resolve_value` filtered every locator by its record's
  publication state, whatever the component. TS before this entry honoured the flag except on a
  `component_relation_parent` / `component_relation_children` hop: the title of an unpublished
  parent was published.
- **Shape after (TS):** with `process.filter_unpublishable: true` those two hops drop the locators
  of unpublished records too.
- **Unchanged:** a column without the flag keeps them; `is_publishable: true` still skips the check;
  a `component_relation_index` hop keeps its references with or without the flag (it lists where a
  record is used, not its relatives).
- **Reason:** a declared filter that lets one relation family through publishes what the column
  says it withholds.
- **Gate reconciliation:** no fixture edit. Gate: `test/unit/diffusion_ddo_hop_native.test.ts`
  (`relatives`, `relatives_published`). Repair on an install: publish again the elements whose
  columns declare the flag over a parent or children component.
