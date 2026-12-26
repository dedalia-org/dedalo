# WC-2026-12-24-diffusion-plain-text-values — three ways to publish a text without its markup

- **Date:** 2026-12-24.
- **Decision:** owner request (publication equal to the v6 one for numisdata29). Code:
  `src/diffusion/parsers/parser_text.ts` (`stripHtml`), `src/diffusion/resolve/resolver.ts`
  (`get_plain_text`, `plainMergedText`).
- **Shape before (PHP):** v6 stripped the markup of a text read through a portal (`img` kept), of
  `get_plain_text`, and of the merged search columns, and left the entities as stored. TS before this
  entry had no equivalent: such a column published its HTML.
- **Shape after (TS):** the parser `parser_text::strip_html` (PHP strip_tags; `keep`: the tag names
  that stay; `trim`: outer spaces removed); the ddo fn `get_plain_text` (the text without its `[…]`
  marks nor markup); and `plain_text: true` in `parser_global::merge_columns`, which turns `<br>`,
  ` | ` and double spaces into the separator and then strips the markup.
- **Unchanged:** every existing column. Entities stay encoded, so escaped markup never becomes
  live; a kept tag is published whole, as the column without the parser publishes it.
- **Reason:** labels and search text are read as text.
- **Gate reconciliation:** no fixture edit. Gates: `test/unit/diffusion_parsers.test.ts` (`strip_html`), `test/unit/diffusion_ddo_hop_native.test.ts` (`text_only`, `search_plain`),
  `test/unit/published_text_area_entities_native.test.ts` (sink census).
