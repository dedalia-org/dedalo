# WC-2026-10-30-health-boot-facts — /health reports the boot migration verdict and the data version

- **Date:** 2026-10-30 (update audit 2026-10-29, findings U-01 / U-04; owner decision D-2).
- **Decision:** DEC-12 (gated: `test/unit/boot_schema_verdict_native.test.ts`,
  `test/unit/health_boot_facts_native.test.ts`, the watchdog drill in
  `test/unit/install_restart_supervisor_tripwire.test.ts`, `test/unit/client_update_code_render.test.ts`).
- **Shape before (TS):** `{result, entity, version, release_kind?, db, install_digest, request_id,
  test_database?}`; 200 when the database answered, else 503. A failed boot migration run was one
  journal line: `/health` stayed green and the code-update sentinel was confirmed, disarming every
  rollback. Nothing compared the installed data version with the code's.
- **Shape after (TS):** three optional keys —
  - `boot_schema`: `ok` | `failed` | `skipped` (smoke boot / no run);
  - `boot_schema_moved`: present only when `boot_schema` is `failed` — `false` (nothing applied: the
    update stays `pending` and the watchdog rolls the code back), `true` or `null` (applied, or
    unknown and read as moved: the sentinel is `needs_restore`, a human restores a backup);
  - `data_version`: `{state: ok|pending|ahead|unknown}` on the wire. The builder computes
    `{state, installed, code}`; since the 2026-10-30 review (#17) the anonymous route serves the
    state only (`health_payload.ts anonymousHealthView`): the version pair is the operator's
    (`bun run update status`), not an unauthenticated caller's.
  `result` is `error` and the status **503 with `db: "ok"`** when `boot_schema` is `failed` or
  `data_version.state` is `ahead`. `pending` (an "Update data" is due) is reported, not red.
- **Status-only consumers, and what each does now:**
  - `client/dedalo/core/common/js/api_transport.js` `check_health` (slow vs dead probe): a 503 whose
    body says `db: "ok"` is ALIVE — a long request keeps its grace.
  - `deploy/dedalo-ts-watchdog.sh`: reads the body (`curl --fail-with-body`, curl >= 7.76). A pending
    sentinel still rolls back first; a red on a boot fact with no pending update logs "NEEDS A HUMAN"
    and neither restarts nor rolls back (no restart loop over a database a restart cannot fix).
  - The update panel (`update_code_phases.js resolve_health_outcome`): `boot_schema: failed` is
    never "updated"; `boot_schema_moved` false keeps watching for the rollback, true/null reports the
    restore at once.
  - Container healthchecks turn unhealthy — the intended readiness signal.
- **Reason:** a tree whose schema did not land must not be confirmed, and an operator must see it.
- **Gate reconciliation:** TS-only; no parity fixture records `/health`. No re-harvest.

## Addendum 2026-12-12 — `boot_schema: waiting` and `no_rollback`

`boot_schema` gains **`waiting`**: the boot HOLDS — it could not read its data version, so it
serves only `/health` (red, 503, never `needs_human`) until the boot is done. While it holds,
`/health` also carries **`no_rollback: true`**, and `deploy/dedalo-ts-watchdog.sh` never starts a
rollback on it (a pending sentinel included: nothing judged the tree, and a migration run an
outage cut may have moved the schema unrecorded) — a restart stays allowed. The update panel reads
`waiting` as any not-yet-ready 503. Canon: WC-2026-12-11-boot-unread-data-version (addendum
2026-12-12).

## Addendum 2026-12-23 — `no_rollback` also while the data version is `ahead` (RDA-059)

A code restore the operator confirmed (`confirm_downgrade`) boots over a newer database, confirms
nothing (SEC7-057), and leaves its sentinel `pending`: the watchdog undid the restore after the
grace. `/health` now carries `no_rollback: true` beside `needs_human: true` while `data_version` is
`ahead` — except when the update run itself ordered the rollback (`ROLLED_BACK_CODE`, still on the
target tree). `unreachable` does not carry it: that tree moved nothing, so the previous code still
fits. A failed migration that did not move the schema still rolls back. Gates:
`test/unit/health_payload_native.test.ts`, `test/unit/watchdog_default_probe_native.test.ts` (the
engine's own body through the shipped script over a pending sentinel).
