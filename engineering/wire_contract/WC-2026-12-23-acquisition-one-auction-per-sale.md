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
