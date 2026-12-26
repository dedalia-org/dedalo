# WC-2026-12-26-diffusion-unpublished-owner-names-nobody — a linked record that is not published names nobody

- **Date:** 2026-12-26.
- **Decision:** owner request (publication equal to the v6 one for numisdata29). Code:
  `src/diffusion/resolve/resolver.ts` (`publishesTarget`, `readsThroughUnpublished`).
- **Shape before (PHP):** v6 published no author of an unpublished publication, whether the author
  was published or not. TS before this entry dropped the published author and named the unpublished
  one: the read-through of a select, portal or autocomplete hop did not look at the record the hop
  starts from.
- **Shape after (TS):** a select, portal or autocomplete hop that starts from an unpublished record
  gives no value.
- **Unchanged:** a PUBLISHED record still names its unpublished people when the column does not
  declare `filter_unpublishable`; `is_publishable: true` still skips every check; parent, children
  and index hops keep their own rule (`WC-2026-12-24-diffusion-filter-unpublishable-relatives`).
- **Reason:** the name of a person marked as not public was published through a record that is not
  public either.
- **Gate reconciliation:** no fixture edit. Gate: `test/unit/diffusion_ddo_hop_native.test.ts`
  (`names`, `names_unchecked`). Repair on an install: publish again the elements whose columns
  reach people, or any record with a publication state, through another linked record.
