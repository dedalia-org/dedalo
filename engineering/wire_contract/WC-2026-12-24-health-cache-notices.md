# WC-2026-12-24-health-cache-notices — `/health` names a process that does not hear the others

- **Surface:** `GET /health`, the optional `notices` list.
- **Before:** the closed vocabulary was `legacy_password_accounts`.
- **Now:** it is `legacy_password_accounts` | `cache_notices_undelivered`. The second one is
  present while this process's cache channel (`src/core/db/cache_channel.ts`, RDA-1445) does
  not get its own probe back: a connection pooler in transaction mode, or a subscription that
  cannot be opened. It never makes the probe red, and carries no detail (the log has it).
- **Client:** no reader branches on the list; an unknown name must be ignored.
- **Gate:** `test/unit/cache_channel_native.test.ts`.
