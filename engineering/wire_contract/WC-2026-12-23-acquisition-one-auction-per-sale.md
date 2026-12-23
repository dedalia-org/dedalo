# WC-2026-12-23-acquisition-one-auction-per-sale — the auction preview says which Auction code it uses and how many pages it left out

- **Date:** 2026-12-23 (RC deep re-audit RDA-071, lane L).
- **Decision:** linking reuses what exists. The Auction code is one rule for the preview and the
  commit: the source's auction number, else the identifier the source gives the sale.
- **Shape before:** `tool_numisdata_acquisition` `preview_url` / `preview_html` answered
  `auction_status: {exists, section_id}`. For a source that prints no number, a single lot's page gave
  the lot's identifier as the auction's, so each lot created an Auction of its own; the preview could
  say "will create" and the commit link, or the reverse. A listing longer than the adapter's 50 pages
  was cut with no message.
- **Shape after (TS):** `auction_status` gains `number` (the code used); `preview_url` gains
  `pages_left_out` (integer, 0 = every page read; a lower bound for a source that does not state its
  total). A lot's page gives its sale's identifier. Nothing already stored is changed: an Auction
  created before under a lot's code is not matched and not merged.
- **Client:** the review screen shows the code and, when pages were left out, a message
  (tool label `pages_left_out`).
- **Reason:** one sale is one Auction record; a cut listing must not read as a whole one.
- **Gate reconciliation:** `test/unit/tool_numisdata_acquisition_commit_native.test.ts` (g, h),
  `test/unit/acquisition_parsers.test.ts`. No parity fixture → no fixture change.

## Addendum 2026-12-23 (RDA-607) — a number inside a title is no auction number

- **Shape before:** biddr and sixbid gave the first digits of the sale's TITLE as `auctionNumber`.
  'Summer Sale 2024' and 'Winter Sale 2024' of one house were one Auction with the code 2024, and
  the second sale's lots were skipped as already imported.
- **Shape after:** both answer `auctionNumber: null`, so the code is the sale's own identifier (the
  rule above). Independently of the code, a lot with the same number in the same Auction record is
  NOT the same lot when its stored source URL names another lot of the same source: it is created.
- **Records already stored:** unchanged. An Auction whose code came from a title is not matched any
  more, so a new lot of that sale creates an Auction with the sale's identifier; lots already
  imported are still found, by their URL.
- **Gate reconciliation:** `tool_numisdata_acquisition_commit_native.test.ts` (j, k),
  `acquisition_parsers.test.ts` (`auctionNumber` pin '77' → null).

## Addendum 2026-12-23 (owner decision) — a lot found by a search links the sale its URL names

- **Shape before:** `commit_lots` of a biddr or sixbid SEARCH batch keyed each lot's Auction on the
  house and the sale's TITLE (the lot's `category`, "<House>, <title>"). Two sales with one title
  were one Auction, and the same sale imported from its own page was another.
- **Shape after:** the key is the sale id inside the lot's canonical URL. The title is still stored
  as the Auction's title. A lot whose URL names no sale is created with no Auction
  (`auction_section_id: null`).
- **Records already stored:** unchanged; an Auction whose code is a title is not matched any more.
- **Gate reconciliation:** `tool_numisdata_acquisition_commit_native.test.ts` (l).
