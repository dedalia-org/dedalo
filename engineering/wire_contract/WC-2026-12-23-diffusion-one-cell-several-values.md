# WC-2026-12-23-diffusion-one-cell-several-values — a cell that receives several values of one language keeps them all

- **Date:** 2026-12-23 (RC deep audit, Phase C2: RDA-621).
- **Code:** `src/diffusion/resolve/transform.ts` (`oneValuePerLang`, `collapsePerLang`),
  `src/diffusion/resolve/resolver.ts` (`singleValued`).

A field over several linked records may end its parser chain with one value per record. The projection wrote them
one after another into the same language's cell, so only the LAST linked record was published.

| Case | Before | After |
|---|---|---|
| several values of one language, `output_format: "json"` | the last | a JSON list, entries with their own type: `[1,2]` |
| the same, any other text format | the last | joined with the last step's `records_separator` (`' | '` by default) |
| `parser_locator::get_section_id` over several records | the last id | the same two rows: `[1,2]`, `1 | 2` |
| an empty value beside a full one | could blank the cell | no value |
| ONE value | bare | unchanged |
| a column that holds one number or date (`output_format: "int"`, INT, DATE…) | the last | unchanged: it takes no list |

A chain that already collapsed its values (`merge`, `default_join`, `text_format`) hands over one value and is
unchanged here (what `merge` does after `text_format`: WC-2026-12-24-diffusion-composed-cells).

Gates: `test/unit/diffusion_datum_replay.test.ts` (the RDA-621 describe; red with the change undone). No frozen
fixture holds such a cell.
