# WC-2026-12-24-diffusion-hop-levels — a ddo can say which hop of its chain makes the published groups or the merged records

- **Date:** 2026-12-24.
- **Decision:** owner request (publication equal to the v6 one for numisdata29). Code:
  `src/diffusion/resolve/resolver.ts` (`resolveHop`), `src/diffusion/resolve/rewriters.ts`
  (`parentsFn`), `src/diffusion/parsers/parser_helper.ts` (`mergeGroups`), `src/diffusion/plan/compile.ts`.
- **Shape before (PHP):** v6 joined with ` | ` at every hop: a catalogue entry's type with two design scenes
  published `["12"] | ["15","16"]`. TS before this entry took groups and records from the FIRST hop
  only: `["12","15","16"]`.
- **Shape after (TS):** the ddo key `level` on a relation hop. `"group"`: each target of that hop is
  one published group (a JSON column joins them with ` | `). `"record"`: each target of that hop is
  one record for `parser_helper::merge`. The option `groups_separator` of `parser_helper::merge`
  (with `merge: "string"`) and `parser_locator::parents` joins the groups of a text column.
- **Unchanged:** without `level` the first hop makes both, as before. A `groups_separator` with no
  `level: "group"`, a repeated level, or a misspelt value refuses the compile.
- **Reason:** one entry per scene is what the public site aligns with its images.
- **Gate reconciliation:** no fixture edit. Gates: `test/unit/diffusion_ddo_hop_native.test.ts` (`inner_*`, `outer_groups`, the refusals), `test/unit/diffusion_parsers.test.ts` (merge groups).
- **Addendum 2026-12-26:** which `groups_separator` refuses the compile, for both parsers. A
  `"level": "group"` hop makes the groups. Without one, the first hop makes them when another ddo
  hangs under it and the column has no `parser_helper::merge`, so `parser_locator::parents` can join
  those. In every other case the option refuses the compile; for `parents` it was ignored with no
  message. A map with a ddo of an ontology package that is not installed is not judged: the column
  stays empty and the element publishes. Gate: `test/unit/diffusion_option_refusals_native.test.ts`.
