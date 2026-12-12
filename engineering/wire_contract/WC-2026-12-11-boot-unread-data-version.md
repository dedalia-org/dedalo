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

## Addendum 2026-12-12 — listen first: the boot HOLDS instead of restarting

- **Decision:** OWNER ruling 2026-12-12 (Phase C §4.2 full verify: the exit-75 restart
  had broken S3-48 — a dead database at boot left NO listener, so `/health` never
  answered `db: "down"` and the installer's dev-serve check could not read why).
  Gates: `test/unit/ops_health_db_down.test.ts` (real server on a dead database: the
  holding listener's `/health` and its refusal of every other route, no exit),
  `test/unit/update_run_boot_native.test.ts` (the preamble holds and retries PAST the
  schedule; a cut migration run re-classifies; server.ts may plant only `hold`),
  `test/unit/health_payload_native.test.ts` (`waiting` is red, never `needs_human`),
  `test/unit/install_dev_serve_native.test.ts` leg B (the dev TCP port holds too),
  `test/unit/watchdog_default_probe_native.test.ts` (pending update + `no_rollback` →
  restart, never rollback; control without the key rolls back).
- **Shape after (TS):** on the FIRST failed data-version read (or a migration run the
  outage cut), the boot binds its own listeners — the unix socket and, when configured,
  the dev TCP port — as a HOLDING listener. `/health` answers through the engine's probe:
  503, `result: "error"`, `db: "down"` (or `"ok"` when the pool answers but the read
  does not), a new `boot_schema` value **`"waiting"`** — red, without `needs_human`
  (the process heals itself) — and **`no_rollback: true`**: the systemd watchdog
  never rolls a pending code update back on it (nothing judged the tree; a cut
  migration may have moved the schema unrecorded), a restart stays allowed (it
  re-reads `.env`, which the holding process does not). `waiting` lasts until the
  real listeners bind (the read, the migrations it then runs, the rest of the boot).
  The holding fact is raised before anything binds; a listener the hold cannot bind
  (the dev port taken) is a refused boot (exit 1, what bound stopped first);
  SIGTERM / SIGINT while holding exit 0 at once. Every other
  request answers the new code **`db.unreachable`** (category `unavailable`, 503,
  retryable, public; label `error_db_unreachable`) in envelope v2 with its `request_id`.
  The preamble retries the read forever on `BOOT_DATA_VERSION_RETRY_MS`, the last wait
  (60 s) repeating; when it reads, it migrates as before, the holding listener is
  released and the real listeners bind the same socket and port. No exit 75 for an
  unreachable database. What stays fail-closed: nothing is migrated, backfilled,
  recorded or confirmed, and no request reaches the database, until the version is read.
- **Reason:** S3-48 and RCY-079 together: monitoring and the installer must read WHY a
  server does not serve (a process that is not listening says nothing), and nothing may
  move on an unclassified database.
- **Gate reconciliation:** TS-only; no parity fixture records `/health` or a boot. No
  re-harvest.
