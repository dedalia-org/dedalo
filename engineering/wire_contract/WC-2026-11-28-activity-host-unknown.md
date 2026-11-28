# WC-2026-11-28-activity-host-unknown — an Activity row never stores an empty dd544 host

- **Date:** 2026-11-28 (RC delta audit RCD-09 residual).
- **Decision:** DEC-12 (gated: `test/unit/activity_host_unknown_native.test.ts`).
- Code: `src/core/api/handlers/activity_log.ts` (`UNKNOWN_ACTIVITY_HOST`, `hostFromClientIp`,
  `logActivity`).
- **Shape before (TS):** the self-opened request scopes (reconcile scheduler, RAG image/embed
  source, read_floor, media jobs, export grid) carry `clientIp: ''` (stdio MCP already carried
  `'unknown'` since WC-2026-11-28-mcp-stdio-request-context — not changed here);
  `hostFromClientIp` mapped only `null`/`undefined` to `'unknown'`, so their dd542 rows stored
  `string.dd544 = [{lang:'lg-nolan', value:''}]`. An emitter passing `host` literally was stored
  verbatim, blank included.
- **Shape after (TS):** absent OR blank (after trim) → `'unknown'` (`UNKNOWN_ACTIVITY_HOST`, the
  spelling the CLI/script rows already carried). Loopback → `'localhost'` unchanged; any other
  value verbatim (trimmed). `logActivity` re-applies the idempotent rule to every entry — the ONE
  place — so no emitter can store an empty host.
- **Not migrated:** rows written before keep `''`; the Activity reader shows them as an empty
  cell, as before.
- **Gate reconciliation:** TS-native only; no frozen fixture replays an activity write.
