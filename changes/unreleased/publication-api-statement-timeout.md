---
title: Publication API v2 time limits now stop slow database statements, MCP included.
type: security
audience: admin
date: 2026-11-28
breaking: false
wc: WC-2026-11-28-publication-statement-timeout
---
A slow query used to keep running on its database connection after the client got its `504`, and on the MCP endpoint nothing limited it at all. Repeated slow anonymous requests could use up the connection pool. Each statement now carries a MariaDB time limit: the new `DB_STATEMENT_TIMEOUT_MS` (default `10000`), or what is left of `REQUEST_TIMEOUT_MS` if that is shorter. MariaDB stops a statement that runs past it, the connection is freed, and the client gets `504`. Set `DB_STATEMENT_TIMEOUT_MS=0` to turn the per-statement limit off.
