# WC-2026-12-24-diffusion-untranslated-empty — a column can stay empty in the languages its text is not translated to

- **Date:** 2026-12-24.
- **Decision:** owner request (publication equal to the v6 one for numisdata29). Code:
  `src/diffusion/plan/compile.ts`, `src/diffusion/project/lang_ladder.ts`
  (`resolveColumnForLang`), `src/diffusion/resolve/resolver.ts` (`mergeColumnsValues`).
- **Shape before (PHP):** v6 published a text with images only in the languages that hold it. TS before
  this entry always fell back to the main language, then to any.
- **Shape after (TS):** `process.untranslated: "empty"`: a row whose language has no value of its own,
  nor a language-neutral one, publishes NULL. A merged column takes nothing from it either.
  `"fallback"` is the default; any other value refuses the compile.
- **Unchanged:** every column without the key; `empty_to_string` and `default_value` still apply.
- **Reason:** a site that shows its own notice for a missing translation needs the empty cell.
- **Gate reconciliation:** no fixture edit. Gates: `test/unit/diffusion_ddo_hop_native.test.ts` (`text_translated`, the refusal).

## Addendum 2026-12-26 — a merged column stays empty as well

A merged column whose sources are all empty in a language published the main-language text there.
It publishes NULL when one of its sources declares `untranslated: "empty"`, also when that source is
the field an alias put in the place of the named one. Gate:
`test/unit/diffusion_ddo_hop_native.test.ts` (`only_untranslated`, `only_replaced`).
