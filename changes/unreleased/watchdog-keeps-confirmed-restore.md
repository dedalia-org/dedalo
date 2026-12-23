---
title: Restoring older code over a newer database is no longer undone by the watchdog.
type: fixed
audience: admin
date: 2026-12-23
---
When you restored a previous code version whose data version is older than the database, and confirmed
it, the server came up red, as it should, and about 15 minutes later the watchdog put the newer code
back — possibly while you were restoring the matching database. The watchdog now leaves a confirmed
restore alone: it neither restarts the server nor rolls the code back until you restore the database
or install newer code. See
[How a code update works](./administration/updates/updating_code_options.md#the-database-is-not-restored).
