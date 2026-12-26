# WC-2026-12-25-diffusion-map-pairs-by-record — `parser_map::custom` pairs the handles of one linked record by that record

- **Date:** 2026-12-25.
- **Decision:** owner request (publication equal to the v6 one for numisdata29). Code:
  `src/diffusion/parsers/parser_misc.ts` (`mapCustom`), `src/diffusion/resolve/resolver.ts` (`linkSlot`).
- **Shape before (PHP):** v6 resolved each author on its own: `Miguel, Beltrán Lloris, , et al.`. TS
  before this entry paired by position and repeated a single value, so an author without a name took
  another author's: `Miguel, Beltrán Lloris, Miguel, et al.`.
- **Shape after (TS):** handles read from the same linked records pair by record; an empty one stays
  empty. A record gives one text per handle: its main-language values, else the language-independent
  ones, else the first language stored, joined with ` | `.
- **Unchanged:** handles that share no linked record: by position, a single value repeated.
- **Reason:** the published author did not exist in the data.
- **Gate reconciliation:** no fixture edit. Gates: `test/unit/diffusion_ddo_hop_native.test.ts`
  (`paired_by_record`), `test/unit/diffusion_parsers.test.ts`.
