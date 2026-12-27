---
title: An update cut off by a database interruption no longer reports success.
type: fixed
audience: admin
date: 2026-12-23
---
When the database connection that holds the update lock was cut while an update ran (a PostgreSQL
restart, for example), **Update ontology** could end with "OK" although the import had not finished,
and maintenance mode stayed on with nothing left to resume the run. Now the same server takes the lock
back and runs the interrupted phase again. If it cannot, the panel reports the update as failed, says
why, and says that restarting the server resumes it. See
[the update run](./administration/updates/index.md#the-update-run).
