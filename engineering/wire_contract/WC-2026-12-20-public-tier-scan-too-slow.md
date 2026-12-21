# WC-2026-12-20-public-tier-scan-too-slow — a table the server cut off is named, not the whole database

- **Date:** 2026-12-20 (code-health register P2-14).

## Shape before

The public-tier reconcile report (`runReconcile('public_tier')` → `detail.unreachable`) listed a
MariaDB database by name when any probe of it failed or ran past a 5 s JS timer; every other
table of that database was still probed (each holding a connection).

## Shape after

- Probes are bounded by the server (`max_statement_time`, `TARGET_PROBE_SECONDS` = 5) and, for the
  connect, by a client ceiling 2 s above it.
- A table whose scan the SERVER ended at the bound is listed in `detail.unreachable` as
  `<database>|<table> (scan exceeded 5s)`; the database answered, so its other tables are still
  compared. Entry shape (a string) unchanged; this is a new string form in the same list.
- A database that does not answer (connection-class failure, or no answer within the client
  ceiling `TARGET_PROBE_CEILING_MS` = the bound + 2 s — which counts the wait for a pool
  connection too) is listed by name as before, and its other tables are NOT probed again in the
  same scan: probing them would only queue more connections behind the one that hangs.

## Reason

A slow table is not an unreachable database: listing the database and skipping its siblings
hid ghosts the scan could still find; probing an unreachable one again only held connections.

## Fixture interaction (DEC-14b)

None: no parity fixture covers the reconcile report. Gate:
`test/unit/public_tier_bounded_probe_native.test.ts` (B, K, K2).
