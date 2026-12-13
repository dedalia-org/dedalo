# WC-2026-12-05-numisdata-acquisition-input-bounds — preview_html refuses a pasted page over 20 MiB; a price cell over 256 characters is not a price

- **Date:** 2026-12-05 (RC deep audit RCX-007, RCX-142; lane W3).
- **Why:** tool_numisdata_acquisition's lot parsers searched pasted (preview_html, on the serving
  loop) and fetched (preview_url) auction pages with unanchored regexes that re-scan a run from each
  of its characters — O(n²): one biddr card with an 80k-digit price span cost ~6 s, one aureo card
  with an 80k-digit description ~8 s. The parsers are now linear scanners (identical results,
  differential-gated); these two bounds cap what one request or one cell can cost at all.
- **Shape before:** `options.html` bounded only by the API request-body cap; any price/estimate cell
  text was scanned whatever its length.
- **Shape after:**
  - preview_html with `options.html` over `MAX_PREVIEW_HTML_BYTES` (= `HARVEST_DEFAULT_MAX_BYTES`,
    20 MiB, UTF-8 bytes — what preview_url would fetch at most) → `request.invalid_options`
    — the wire carries the publicMessage "The pasted page is too large to preview; save a single
    catalogue page." (the log-only message names the byte limit) — before any parsing. No new code.
  - parsePrice / parsePriceRange / parseEuropeanPrice: a cell whose cleaned text exceeds
    `MAX_PRICE_TEXT_CHARS` (256) parses to null (the lot's price / estimate / currency field is
    null), never scanned or truncated. Description-level extractors (weight, diameter, material,
    denomination, ruler/date, catalogue citation) are NOT length-capped — linear scanners only.
- **Compatibility:** real price cells are a few dozen characters ("1,234.56 EUR", "500 - 700 GBP",
  "6.000 €"); a real auction page is well under 20 MiB, and today's authenticated API body cap
  (8 MiB) is already below the new bound, so no request that reaches the handler now changes
  outcome through the html bound.
- **Gates:** `test/unit/numisdata_parser_linear_native.test.ts` — T (N vs 4N through the real
  adapters' parseLots), D (differential against the retired regexes kept verbatim), B1 (price cap
  at/over the bound), B2 (preview_html oversize refused by UTF-8 bytes; at the bound admitted).

## Addendum 2026-12-13 — the two bounds did NOT cap what one request costs (RCY-016)

The sentence "these two bounds cap what one request or one cell can cost at all" held for the
regexes only. The DOM walk the parsers wrap was still super-linear on NESTED markup: a 128 KB
pasted page of `<i>` nested under a biddr `.lot-bidding` held the serving loop ~190 s, well inside
the 20 MiB byte cap. What bounds a request's cost now is the page's WEIGHT at load — node count,
depth and a per-page work budget in `src/core/harvest/html_selection.ts` — plus linear parser walks
(outermost cards, one-pass labels): `WC-2026-12-13-harvest-page-weight-bounds`. The byte cap stays
as the first, cheapest refusal.
