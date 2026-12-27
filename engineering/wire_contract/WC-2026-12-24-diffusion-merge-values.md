# WC-2026-12-24-diffusion-merge-values — `parser_helper::merge` can join or split the several values of one component, and keeps an `empty_value` placeholder in its slot

- **Date:** 2026-12-24. Refines WC-2026-11-22-diffusion-ddo-empty-value and
  WC-2026-12-23-diffusion-nested-empty-value-order.
- **Decision:** owner request (publication equal to the v6 one for numisdata29). Code:
  `src/diffusion/parsers/parser_helper.ts` (`merge`), `src/diffusion/parsers/types.ts` and
  `item_bridge.ts` (`placeholder`), `src/diffusion/resolve/resolver.ts` (`emptyValuePlaceholder`).
- **Shape before (PHP):** v6 joined the values of one component with ` | ` whatever joined the
  records, and `split_string_value` turned them into list members (`["Arse","Saguntum"]`). TS
  before this entry joined them with `records_separator` only. A placeholder names its hop, which
  is no source column, so a column-aware merge dropped it: `["1","3"]` for `["1","0","3"]`.
- **Shape after (TS):** two options. `values_separator` joins the values of one component (default:
  `records_separator`, the bytes of before). `split_values: "<text>"` splits each slot by that text
  so every value is its own list element; a `string` / `flat` column re-joins them with
  `values_separator`. A placeholder that holds a value takes the first column of its slot.
- **Unchanged:** a placeholder with a null value is still dropped (WC-2026-12-23-…); a value of a
  component that is no column is still dropped; without the options every other byte is the same.
- **Reason:** two names of one mint are not two records; per-item alignment is the contract of
  `empty_value`.
- **Gate reconciliation:** no fixture edit. Gates: `test/unit/diffusion_parsers.test.ts` (merge),
  `test/unit/diffusion_ddo_hop_native.test.ts` (`hoards_merged`).
- **Addendum 2026-12-26:** a `split_values` that is not a non-empty text, or a `values_separator`
  that is not a text, refuses the compile (`src/diffusion/parsers/option_rules.ts`): it published the
  default shape, or a wrong separator, with no message. With `mark_untranslated`, each element is
  marked on its own after the split: `["<mark>Arse</mark>","<mark>Saguntum</mark>"]`, never
  `["<mark>Arse","Saguntum</mark>"]`; a `string` / `flat` column keeps one mark. Gates:
  `test/unit/diffusion_option_refusals_native.test.ts`, `test/unit/diffusion_parsers.test.ts`.
