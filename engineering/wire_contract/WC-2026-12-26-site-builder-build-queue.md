# WC-2026-12-26-site-builder-build-queue — a build may wait for its turn, says its place, and can be cancelled while it waits

- **Date:** 2026-12-26 (RC deep re-audit RDA-860, pre-RC1 item 5).
- **Decision:** at most two builds of an instance run at once, which is what the slice its runs share
  has room for. The next ones wait, first come first served, at most eight; past that a build is refused.
- **`build`** (daemon `POST /v1/sites/:slug/build`): still 202 `{ build_id }`, at once. New refusal
  `max_waiting_builds` (429). Nothing is recorded for a refused build.
- **`get_build`**, and `last_build` in `list_sites`: `outcome` gains `queued` and `cancelled` (before:
  `running|success|failed`); new member `queue_position` (1 is the next; `null` unless `queued`).
  `started_at` is when the build was asked for while it is `queued`, then when it started. `log` is
  empty while `queued`, as while `running`. A build that waited when the daemon stopped or died is
  `failed`, never `queued`.
- **New action `cancel_build`** `{ slug, build_id }` (daemon `POST /v1/sites/:slug/builds/:id/cancel`,
  `actor` required, audited as `cancel_build`) → the build's record, `outcome: cancelled`. A build
  that runs or has ended: `build_not_waiting` (409). An unknown one: 404.
- **Codes:** `site_builder.build_queue_full` (429, retryable, reason `max_waiting_builds`) and
  `site_builder.build_not_waiting` (409, not retryable, reason `build_not_waiting`).
- **Pairing of versions:** update the daemon and the engine together. An older client reads `queued`
  as a failed build; the build goes on.
- **Gates:** `publication/site_builder/tests/build_queue.test.ts`; `test/unit/tool_sitebuilder.test.ts`,
  `tool_sitebuilder_stream_codes.test.ts`, `tool_sitebuilder_authz_native.test.ts`;
  `client/dedalo/test/client/js/test_tool_sitebuilder.js`. No parity fixture carries `tool_sitebuilder`.
