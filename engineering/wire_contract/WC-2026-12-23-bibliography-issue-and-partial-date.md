# WC-2026-12-23-bibliography-issue-and-partial-date — a harvested article carries its volume, its issue and only the date its source gives

- **Date:** 2026-12-23 (RC deep re-audit RDA-684, RDA-765, RDA-766, RDA-767, lane E).
- **Shape after (TS), `tool_bibliography_acquisition`:**
  - a previewed publication has `issueNumber` (new, string or null) beside `seriesNumber` (the volume,
    or the whole issue text when it names neither), and `citationUnread` (new, string or null): a part
    of the source's citation that was not read, shown and never stored. `commit_publications` writes
    `issueNumber` to `rsc222`, the field the Zotero import writes the issue to.
  - `rsc224` gets the parts of the date the source gives: a year alone has no month or day.
  - `document_error` may be `resource.conflict`: the record had a document when the download ended.
  - `preview_html` refuses a document that is no OAI-PMH response, and `preview_url` a bare `/oai`
    address, with `request.invalid_options` and a sentence that names what can be given.
- **Shape before:** the issue was dropped; `Volume 12` was stored as `ume`; `2011` was stored as
  2011-01-01; the downloaded PDF replaced one added meanwhile; both previews ended in "nothing found".
- **Gates:** `test/unit/acquisition_parsers.test.ts`, `harvest_html_bounds_native.test.ts` (B2b),
  `tool_bibliography_acquisition_commit_native.test.ts`. No fixture change.
