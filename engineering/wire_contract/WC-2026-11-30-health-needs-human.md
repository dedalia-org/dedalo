# WC-2026-11-30-health-needs-human — /health says when a red is a fact no restart can change

- **Date:** 2026-11-30 (RC deep audit `audits/2026-11-29_rc_deep/` RCX-069, S2).
- **Decision:** RC deep audit REMEDIATION W8. DEC-12 gates: the watchdog drill in
  `test/unit/install_restart_supervisor_tripwire.test.ts` (every boot-schema ×
  data-version body `buildHealthPayload` serves, fed to the real script) and
  `test/unit/container_watchdog_native.test.ts` (RCX-069 leg).
- **Shape before (TS):** no such key. Which reds need a human was a second list in
  `deploy/dedalo-ts-watchdog.sh` (`boot_schema: failed`, `data_version.state: ahead`)
  that missed `unreachable` (red since T2 D08-b): a v6 database never migrated was
  restarted every 30 s, forever. The container watchdog recycled any red after a green.
- **Shape after (TS):** optional `needs_human: true`, present only when `boot_schema`
  is `failed` or `data_version.state` is `ahead` or `unreachable`
  (`health_payload.ts restartCannotHeal`), served on the anonymous view too. Both
  watchdogs read this key alone: the systemd one neither restarts nor rolls back (a
  pending sentinel still rolls back first, as before); the container one never
  escalates (SIGTERM to PID 1). An ordered code rollback stays red without it.
- **Boot side (same finding):** the data version is classified BEFORE any boot
  migration; `unreachable` (or unread) runs none, backfills no search store, starts no
  online lane, confirms nothing (`run/boot.ts bootRunDecision`, gated in
  `test/unit/update_run_boot_native.test.ts`).
- **Reason:** a restart re-reads the same database; one decision, in the server,
  instead of a list per consumer that drifts.
- **Gate reconciliation:** TS-only; no parity fixture records `/health`. No re-harvest.
