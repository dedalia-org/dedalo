---
title: A v7 server started on a v6 database that was never migrated no longer changes it, and is no longer restarted every 30 seconds.
type: fixed
audience: admin
date: 2026-11-30
wc: WC-2026-11-30-health-needs-human
---
Before, the first v7 boot applied its own schema migrations and the search-store backfill to such a database before noticing it was a v6 one. The watchdog then restarted the server every 30 seconds, forever. Now the boot reads the data version first and changes nothing on a database of an older major. `/health` carries a new `needs_human: true` key whenever it is red for a reason no restart can fix: a failed boot migration, or a data version ahead of the code or never migrated. Both the systemd watchdog and the container healthcheck read that key and stop restarting. The troubleshooting row in [Migrating from v6](./install/migrating_from_v6.md) now gives the real fix: run Phase A on v6, dump again, re-create the empty v7 database, and restore.
