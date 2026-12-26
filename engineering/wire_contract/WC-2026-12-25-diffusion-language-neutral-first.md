# WC-2026-12-25-diffusion-language-neutral-first — a component's language-independent value comes before its main-language one

- **Date:** 2026-12-25.
- **Decision:** owner request (publication equal to the v6 one for numisdata29). Code:
  `src/diffusion/parsers/parser_helper.ts` (`mergeRecords`, through `lang_views.ts` `langViewsOf`).
- **Shape before (PHP):** `Otón` in Spanish and `Otho` without language published `Otho` in English.
  TS before this entry published `Otón`: the merge gave no language-independent row, so the fallback
  went to the main language.
- **Shape after (TS):** when one component holds both kinds of value, the merge also gives the
  language-independent row, and a language without its own value takes it.
- **Unchanged:** languages with their own value; components that hold one kind only.
- **Reason:** the documented fallback is language, language-independent, main language; the merge
  skipped the second step.
- **Gate reconciliation:** no fixture edit. Gate: `test/unit/diffusion_parsers.test.ts`.
