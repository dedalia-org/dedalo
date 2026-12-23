# WC-2026-12-23-acquisition-rerun-completes — a re-run of an acquisition fetches what an earlier one left out

- **Date:** 2026-12-23 (RC deep re-audit RDA-237, RDA-335, RDA-336, RDA-389, RDA-390, lane L3).
- **Decision:** a record that already exists is still never rewritten, but the media an earlier import
  could not fetch is asked for again while the record holds none, through the write door and under the
  re-run's own bulk id.
- **`commit_lots`:** a `skipped: true` line may carry `images_created` / `images_error` /
  `images_orphaned` (they were always empty there).
- **`commit_publications`:** a `skipped: true` line may carry `document_imported` / `document_error`.
  A PDF past the batch budget answers `tool.too_many_items` with a sentence (was `rate.limited`,
  "Too many requests"). New `stopped_by`: `user` | `time_limit` | `null`; `stopped` stays its boolean.
  `abstract_skipped[].reason` gains `over_limit`: variants past the 20th were dropped unreported.
- **`preview_html`, sixbid.com:** a page saved from the browser answers `tool.unsupported_target` with
  a sentence (was `internal.unexpected`).
- **Gates:** `test/unit/tool_numisdata_acquisition_commit_native.test.ts`,
  `test/unit/tool_bibliography_acquisition_commit_native.test.ts`.
