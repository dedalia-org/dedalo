# WC-2026-12-24-diffusion-date-range-text — a date can be published with only the parts it holds, and its end

- **Date:** 2026-12-24.
- **Decision:** owner request (publication equal to the v6 one for numisdata29). Code:
  `src/diffusion/parsers/parser_date.ts` (`rangeText`).
- **Shape before (PHP):** v6 displayed a date as `2012/05/16`, `2012/08` or `2012`, and a range as start and
  end. `parser_date::string_date` pads the missing parts (`2012/08/00`) and publishes one end.
- **Shape after (TS):** the parser `parser_date::range_text`: the parts the date holds joined by
  `separator` (default `/`), then `range_separator` (default ` - `) and the end. An end declared but
  empty publishes the separator alone, as v6 did.
- **Unchanged:** every other date parser.
- **Reason:** `2012/08/00` is not a date.
- **Gate reconciliation:** no fixture edit. Gates: `test/unit/diffusion_parsers.test.ts` (`range_text`).
