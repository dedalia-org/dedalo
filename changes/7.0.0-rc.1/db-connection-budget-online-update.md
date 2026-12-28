---
title: Each Dédalo process may now hold one more database connection while a database update runs after start-up; the connection budget is higher.
type: changed
audience: admin
date: 2026-12-17
breaking: false
---
Some database updates run after the server has started (they build indexes or widen columns without stopping the site). Such an update now runs on a connection of its own instead of borrowing one from the request pool. When the update reconnects the pools, the old connections now close at once; before, they stayed open until the update finished. With the other changes of this version, the connection budget for each process is `DB_POOL_MAX + 2 × DB_MAINTENANCE_POOL_MAX + 5` (19 with the defaults). The database settings page also now counts the connection every process keeps open so that other processes can tell it is alive, which it left out before, and its pool-size figure for a server with two publication runners is corrected from 36 to 57 connections. Check that the server, each publication runner and any other Dédalo process together still stay below PostgreSQL's `max_connections`.
