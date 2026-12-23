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
