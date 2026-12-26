# WC-2026-12-23-string-equal-ignores-edge-blanks — `=` and `!=` read no blanks at the edges of a stored text

- **Date:** 2026-12-23 (RC deep re-audit RDA-776, lane E).
- **Decision:** the string family's `=` compares both sides without the blanks at their edges (what
  `String.trim` drops), and `!=`, its complement, does the same. `==`, the quoted literal and every
  other operator are unchanged.
- **Shape before:** `=REF-1` did not find a stored `REF-1 `, and `!=REF-1` listed it.
- **Shape after (TS):** `=REF-1` finds it, `!=REF-1` does not list it.
- **Reason:** the importers' code lookup narrows with `=` and then compares trimmed values. A code
  typed with a trailing blank was never a candidate, so every import made a second record.
- **Same day, no wire change:** the lookup quotes a code that is itself wrapped in apostrophes, so
  that `=` drops only the added pair.
- **Not covered:** a code field that is a link or holds formatted text is narrowed with `==`, which
  compares the text as stored.
- **Gates:** `test/unit/marc_identity_native.test.ts` (RDA-776),
  `test/unit/search_pattern_escape_tripwire.test.ts`. No fixture change.
