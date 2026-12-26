# WC-2026-12-25-diffusion-id-merge-columns — a `parser_helper::merge` step with an `id` counts the columns of that source only

- **Date:** 2026-12-25. Refines WC-2026-12-24-diffusion-merge-values.
- **Decision:** owner request (publication equal to the v6 one for numisdata29). Code:
  `src/diffusion/resolve/transform.ts` (`injectStepOptions`), `src/diffusion/resolve/resolver.ts`
  (`leafMergeColumns`).
- **Shape before (PHP):** v6 resolved each source on its own (`resolve_multiple`) and joined the
  results: `Peter, Bagwell Purefoy # primary: Bagwell Purefoy, Peter`. TS before this entry gave a
  step with an `id` every column of the field, so the other source added an empty slot:
  `Peter, Bagwell Purefoy,  # …`.
- **Shape after (TS):** a step with an `id` gets the columns whose ddo declares that `id`.
- **Unchanged:** a step without `id`; a step whose `id` no column declares.
- **Reason:** the step does not see the values of the other sources, so their slots are always empty.
- **Gate reconciliation:** no fixture edit. Gate: `test/unit/diffusion_ddo_hop_native.test.ts`
  (`two_sources`).
