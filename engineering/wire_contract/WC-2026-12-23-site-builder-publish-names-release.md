# WC-2026-12-23-site-builder-publish-names-release — a publish names the release that was previewed; a build answer carries the end of its log

- **Date:** 2026-12-23 (RC deep re-audit RDA-074, RDA-073, RDA-072, RDA-331, lane O).
- **Decision:** what goes live is what the publisher saw. A site is shared, so any publisher's
  build may move the draft while another's preview stays open.
- **Shape before:** `tool_sitebuilder.publish` and the daemon's `POST /v1/sites/:slug/publish` took
  `{ confirm: true, note? }` and published whatever preprod served at that moment.
- **Shape after (TS):**
  - `release` is required beside `confirm`. The engine refuses its absence
    `site_builder.invalid_id`; the daemon answers 422.
  - When preprod serves another release, the daemon answers 409 with `reason: preview_changed`,
    which is `site_builder.preview_changed` (409, not retryable). Nothing is published.
  - `preview` also answers `production_url`, the address a publish makes public (the dialog named the
    draft's).
  - `get_build.log` is the last 64 KB of the log, led by `[N earlier bytes are not shown]` when cut
    (before: the whole file). A record left `running` with no build behind it answers
    `outcome: failed` (before: `running` for ever).
  - A daemon answer over `MAX_RELAY_RECORD_BYTES` (8 MiB) is `site_builder.failed`, never read whole.
- **Pairing of versions:** a daemon with this change refuses the publish of an older engine (422);
  an older daemon ignores `release`. Update both.
- **Client:** `sitebuilder_controller.js` sends the release of the preview it shows and, on
  `site_builder.preview_changed`, loads the new draft. Publish is disabled when nothing is built.
- **Gates:** `publication/site_builder/tests/publish.test.ts`, `tests/build.test.ts`;
  `test/unit/tool_sitebuilder.test.ts`; `client/dedalo/test/client/js/test_tool_sitebuilder.js`.

## Addendum 2026-12-25 — a running build answers no log

- **Shape before:** `get_build.log` was the last 64 KB written so far, also while the build ran.
- **Shape after:** while `outcome` is `running`, `log` is `''`. Once the build ended (`success` or
  `failed`) it is the last 64 KB, as above. The field is always there and always a string.
- **Reason:** a running build is polled every 1.5 s and the client shows the log only at the end, so
  each poll carried up to 64 KB nobody read. A consumer that followed the log live reads it at the end.
- **Gate:** `publication/site_builder/tests/build.test.ts` ("the answer for a build still running
  carries no log; the ended one does"). No frozen fixture holds this route: no re-harvest.
