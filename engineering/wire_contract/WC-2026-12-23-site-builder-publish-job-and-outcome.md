# WC-2026-12-23-site-builder-publish-job-and-outcome — a publish is a job; a change with no answer says so; production's releases are served

- **Date:** 2026-12-23 (RC deep re-audit RDA-442, 543, 544, 577, 098, lane N3).
- **Decision:** the daemon goes on with what it accepted, whatever the engine stopped waiting for.
  So the engine never says "not reachable" about a change that may have been carried out, and what
  takes long is a job that is asked about.
- **`publish`** (daemon `POST /v1/sites/:slug/publish`): before, 200 `{ release, url }` when the copy
  ended. After, 202 `{ publish_id }` at once; `preview_changed`, `no_build` and busy are still refused
  synchronously. New action **`get_publish`** `{ slug, publish_id }` →
  `{ id, outcome: running|success|failed, started_at, finished_at, release, error, url }`.
- **New actions `releases`** `{ slug }` → `{ releases (newest first), current, url }` and
  **`rollback`** `{ slug, release, confirm: true }` → `{ release, url }`. Both answer for a site whose
  workspace is gone or unreadable.
- **`session_start`**: the engine makes `session_id` (UUID), records its owner, then sends it.
- **`session_history`**: each entry has `own`; the answer has `other_running`.
- **`list_sites`**: every entry has `slug`. A site that cannot be read is listed with
  `manifest: null`, `problem: manifest_unreadable|workspace_missing` and `production: { url, release } | null`
  (before: it was missing from the list).
- **Codes:** `site_builder.outcome_unknown` (503), `site_builder.release_gone` (409, reason
  `release_gone`), `site_builder.public_address_missing` (409, reason `public_api_url_missing`),
  `site_builder.turn_output_too_long` (503, reason `turn_output_too_long`): none retryable. Reason
  `site_publishing` → `site_builder.busy`.
- **Pairing of versions:** update the daemon and the engine together. An older engine reads a new
  daemon's publish as done with no address; an older daemon has no `get_publish`.
- **Gates:** `test/unit/tool_sitebuilder.test.ts`, `tool_sitebuilder_authz_native.test.ts`,
  `tool_sitebuilder_stream_codes.test.ts`; `publication/site_builder/tests/publish.test.ts`;
  `client/dedalo/test/client/js/test_tool_sitebuilder.js`.
