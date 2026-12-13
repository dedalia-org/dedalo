# WC-2026-12-11-boot-unread-data-version — a boot that cannot read its data version moves nothing and restarts

- **Date:** 2026-12-11 (RC delta re-audit `audits/2026-11-29_rc_deep/delta_reaudit/`
  RCY-079, RCY-113, RCY-315; closes RCX-069's remaining half, RCX-153's confirm half).
- **Decision:** Phase C remediation, workstream C8. DEC-12 gates:
  `test/unit/update_run_boot_native.test.ts` (the preamble's unread / blip / unreached
  legs; the real reader over a scratch v6-shaped `matrix_updates` in a rolled-back
  transaction) and `test/unit/update_run_boot_state_machine_native.test.ts` (RCY-315:
  a confirm that FAILED is retried, also through the real confirm on an unwritable
  sentinel directory).
- **Shape before (TS):** the strict data-version reader queried `matrix_updates.data`
  only; a v6 dump (version in `datos`) failed the read → `unknown` → the boot ran every
  v7 migration and the search-store backfill on it, and `/health` stayed green with
  `data_version.state: "unknown"`. Any read failure (the database still starting) was
  `unknown` too and migrated; a migration run that failed because the database was down
  latched `boot_schema: failed` + `needs_human: true` for the life of the process and
  flipped a pending code update's sentinel to `needs_restore` ("restore a backup"). A
  boot confirmation whose sentinel write failed was logged once and never retried.
- **Shape after (TS):** the reader reads the column the catalog shows (`data` v7, `datos`
  v6), so a v6 dump answers `data_version.state: "unreachable"` (red, `needs_human`).
  A FAILED read is not a classification: the preamble retries it for ~107 s, then the
  process exits 75 (the planned-restart code) for its supervisor — no migration, no
  backfill, no verdict, no sentinel write. A failed migration run on a database that no
  longer answers likewise records nothing and restarts. `unknown` now means only "read,
  no version row" (a fresh install), as before. `confirmBootedCodeUpdate` returns
  `confirmed | nothing_to_do | refused | failed`; `failed` is retried on the RCX-153
  backoff. The `/health` vocabulary is unchanged.
- **Reason:** fail closed: a boot that could not classify its database must never move
  its schema, and a transient outage must never be reported as a fact needing a human.
- **Gate reconciliation:** TS-only; no parity fixture records `/health`. No re-harvest.
