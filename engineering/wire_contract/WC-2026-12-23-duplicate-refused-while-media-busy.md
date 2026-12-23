# WC-2026-12-23-duplicate-refused-while-media-busy — a duplicate waits for the files of its source

- **Date:** 2026-12-23 (owner decision 2026-12-23, follow-up of RDA-170).
- **Was:** a duplicate whose source had an upload or a version build running created the clone, left that
  component without files and said so in the server log only.
- **Now:** `dd_core_api:duplicate` (and the MCP duplicate) answers `media.build_running` (409) and nothing is
  inserted. Every media component of the source, and of every dataframe target the duplicate would copy, is held
  before the first insert; the clone's own are held inside its birth transaction. The holds last until the files
  are copied, so no upload or build can start in between.
- **Also refused:** a second duplicate of the same record while the first one still copies, and a delete of the
  source meanwhile (the delete door already asked for the same hold).
- **`retryable` stays `false`:** the browser resends a retryable answer by itself under the same idempotency key,
  and the ledger answers that resend `idempotency.outcome_unknown`, which would hide the reason. The sentence tells
  the person to wait and try again; a new click is a new operation.
- **Gates:** `test/unit/duplicate_record_media_verdict_native.test.ts` (F3, F4, H2).
