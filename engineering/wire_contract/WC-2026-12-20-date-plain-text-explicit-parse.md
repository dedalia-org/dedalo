# WC-2026-12-20-date-plain-text-explicit-parse — a plain-text date q is parsed as [op][sign]date; a claimed date comparison that cannot be parsed refuses

- **Date:** 2026-12-20 (code-quality program, P3-8).
- Code: `src/core/search/builders/builder_date.ts` (`parsePlainTextDate`, `PLAIN_TEXT_DATE`, `COMPARISON_CLAIM`), read by the matrix date builder AND the Time Machine / activity filter (`src/core/resolve/tm_filter.ts` `emitDate`, the dd559 "When" column), both through `normalizeDateQ`.
- Amends: WC-2026-12-16-search-picker-date-index-mcp-bounds (RCZ-100 — its drop rule for text that is no date stands).

## Shape before → after

| Plain-text date `q` (matrix date field or TM "When") | Before | After |
|---|---|---|
| `>=-200`, `<=-200`, `>= -200` (two-character operator + BCE sign) | not matched → the clause DROPPED silently (unfiltered result) | op `>=` / `<=`, year −200 — the clause filters |
| a CLAIMED date comparison that is no valid date: `>=1936-13`, `<=1936-05-32`, `>=1936-00`, `>=1936--05` (a day without a month), `>=1936-1940` (a range) | dropped silently, or (`>=1936-13`) narrowed to the year | `search.invalid_sqo` (400) — never dropped |
| digits-only text whose month/day is out of range (`2004-15-3`, an inventory number; `1936-1940`), or a day without a month (`1936--05`) | narrowed to the year (`2004`); `1936--05` read as 5 January | not a date: the clause drops, like `#12` (RCZ-100) |
| text operators and operator-then-words (`=2004-15-3` — a bare `=` is the string builder's 'equal' —, `==2004`, `!=2004`, `=>200`, `!200`, `>5 items`, `>=1936x`) — aimed at the picker's TEXT fields | dropped (`=2004-15-3`: narrowed to the year) | dropped (RCZ-100) — a text field's matches are never lost to a date refusal |
| `1936-`, `>=1936-05-`, `>=1936-0` (typing in progress — a lone `0` month/day is still being typed) | year / year-month | unchanged (the lone `0` reads as absent) |
| free text with no comparison claimed (`roma`, `#12`, `'98`, `(1936`, `--200`, `<b>`) | dropped | unchanged (RCZ-100 owner ruling) |

A date comparison is CLAIMED when the text is an ORDERING operator (`<`, `>`, `<=`, `>=`) followed by nothing but a (signed) run of date characters; a bare `=` claims nothing (it is also the text fields' 'equal'), though `=-200` / `=1936-05` still parse and filter. That is the line between the picker's free text — which contributes nothing to a date field and must never fail the fan-out its text fields answer — and a date filter the operator typed, which is honoured or refused.

## Gates

`test/unit/builder_date_plain_text_matrix.test.ts` — parsed / dropped / refused matrix; the builder renders `>=-200` / `<=-200` exactly as the structured `{start:{year:-200}}` value and drops `==2004` / `=2004-15-3` / `>5 items`; the TM "When" leg (`conformTmFilter` dd559) filters `>=2024-05`, refuses `>=2024-13`, drops `==2024` / `2024-15-3`. `test/unit/request_inner_fanout_native.test.ts` RCZ-100 legs unchanged.

**Fixture interaction (DEC-14b):** `test/fixtures/builder_shallow_snapshot.json` date cases (`2020`, `2020-05-03`, `>2020`, `<=2020-05`, `=2020`, `garbage`) render unchanged; no re-harvest.
