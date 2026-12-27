---
title: A change made through the stand-alone MCP server, a terminal command or a publication run reaches the web server's lists and labels at once.
type: fixed
audience: admin
date: 2026-12-24
wc: WC-2026-12-24-health-cache-notices
---
Dédalo keeps option lists, labels and the ontology in memory, and each process keeps its own copy. A record or an ontology change made in one process left the old answer in the others until something was saved there, or until a restart. The processes of one installation now tell each other through the database, in both directions. The same goes for the tools registry (a tool switched off by a command) and for rebuilt search tables.

Each process holds one more database connection for this: count `DB_POOL_MAX + 2 × DB_MAINTENANCE_POOL_MAX + 5` per process, 19 with the defaults. It needs a direct connection, or a connection pooler in session mode. Behind a pooler in transaction mode (PgBouncer) it cannot work: the log says so, and `/health` lists the notice `cache_notices_undelivered`.
