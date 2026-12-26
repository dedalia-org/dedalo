# WC-2026-12-24-diffusion-calculated-references — a `component_relation_related` column can publish the references the record derives, and mark an untranslated text

- **Date:** 2026-12-24.
- **Decision:** owner request (publication equal to the v6 one for numisdata29). Code:
  `src/diffusion/resolve/resolver.ts` (`resolveHop`, `inMainLanguage`),
  `src/diffusion/parsers/parser_helper.ts` (`mark_untranslated`), `src/diffusion/plan/compile.ts`.
- **Shape before (PHP):** v6 published the stored references and then the calculated ones (a type that
  another type points to), the calculated labels always in the main language, and wrapped a stored
  label taken from another language in `<mark>`. TS before this entry published the stored ones only.
- **Shape after (TS):** two options. The ddo key `calculated_references: "row_language" |
  "main_language"` appends the derived references after the stored ones, their values in the row's
  language or always in the main one. `parser_helper::merge` accepts `mark_untranslated: true`: a
  text taken from another language is published inside `<mark>`; a language-neutral one never is.
- **Unchanged:** without the options every byte is the same. Each derived record passes the same
  read check as any other target, and is named by the column, not queued for publication.
- **Reason:** an equivalence is mutual; its reader must not depend on which record stores it.
- **Gate reconciliation:** no fixture edit. Gates: `test/unit/diffusion_ddo_hop_native.test.ts` (`related_*`, the refusals), `test/unit/diffusion_parsers.test.ts` (merge).
