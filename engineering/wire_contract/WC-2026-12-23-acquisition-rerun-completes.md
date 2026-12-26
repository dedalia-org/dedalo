# WC-2026-12-23-acquisition-rerun-completes — a re-run of an acquisition fetches what an earlier one left out

- **Date:** 2026-12-23 (RC deep re-audit RDA-237, RDA-335, RDA-336, RDA-389, RDA-390, lane L3).
- **Decision:** a record that already exists is still never rewritten, but the media an earlier import
  could not fetch is asked for again while the record holds none, through the write door and under the
  re-run's own bulk id.
- **`commit_lots`:** a `skipped: true` line may carry `images_created` / `images_error` /
  `images_orphaned` (they were always empty there).
- **`commit_publications`:** a `skipped: true` line may carry `document_imported` / `document_error`.
  A PDF past the batch budget answers `tool.too_many_items` with a sentence (was `rate.limited`,
  "Too many requests"). The run has no time limit of its own (owner decision 2026-12-23: the ten minutes of
  SEC7-145 contradicted the documented batch of 200); it ends when done or when somebody stops it, so
  `stopped` alone says which, and the `stopped_by` added earlier the same day is gone.
  `abstract_skipped[].reason` gains `over_limit`: variants past the 20th were dropped unreported.
- **`preview_html`, sixbid.com:** a page saved from the browser answers `tool.unsupported_target` with
  a sentence (was `internal.unexpected`).
- **Gates:** `test/unit/tool_numisdata_acquisition_commit_native.test.ts`,
  `test/unit/tool_bibliography_acquisition_commit_native.test.ts`.

## Addendum 2026-12-24 (RDA-1626, RDA-1671)

- **`commit_publications`:** a PDF larger than what the batch has left of its 200 MB (but not than the 50 MB one PDF
  may be) answers `tool.too_many_items` ("Import the same publications again"), as every later one; it was
  `harvest.too_large`, and each later PDF was asked for and cut again.
- **Lot texts (`preview_*`, `commit_lots`):** a line break or a block's boundary of the page is a newline in
  `description` for biddr, aureo and the numisbids cards (a blank for jesusvico and in the titles), as the
  numisbids lot page already was. Before, the words on each side were joined: `RIC 207<br>18 mm` cited RIC 20718.
- **Gates:** `tool_bibliography_acquisition_commit_native.test.ts`, `acquisition_parsers.test.ts`.

## Addendum 2026-12-24 (RDA-1177, RDA-1095)

- **`commit_publications`:** the `document_error` of a PDF past the batch's budget is
  `tool.unsupported_target` with `details.reason_key` `pdf_budget_spent` (`pdf_not_reached` in a run
  stopped before the PDF was asked for) and the tool's own sentence. It was `tool.too_many_items`
  without the `count` / `limit` its label needs, so the panel showed `${count}` and `${limit}`.
- **`preview_html`:** `next_page_token` (additive, only when present): the text of the document's
  `resumptionToken`, i.e. the file is one page of a longer `ListRecords` answer.
- **Gate:** `tool_bibliography_acquisition_commit_native.test.ts`.
