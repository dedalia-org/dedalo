---
title: The server now warns when a connection pooler drops the time limit of database statements.
type: fixed
audience: admin
date: 2026-12-25
---
Behind PgBouncer, Dédalo connects only when `ignore_startup_parameters` lists `statement_timeout`, `lock_timeout` and `options`, and then `DB_STATEMENT_TIMEOUT_MS` is not applied: a runaway statement is not stopped. Nothing said so. The server now compares the limit in force with the configured one when it starts, and logs `statement_ceiling_not_applied` when they differ. The setting PgBouncer needs, and what is lost with it, are in the [configuration reference](./administration/configuration/config_db.md).
