---
title: Restoring the previous code while an update waits for a database restore is no longer undone.
type: fixed
audience: admin
date: 2026-11-28
breaking: false
wc: WC-2026-11-28-restore-pending-confirm-scope
---
While an update run that ended in `NEEDS_DB_RESTORE` was still open, the server also left the
code restore of the previous release unconfirmed, so the watchdog could roll that restore back to
the failed code at the next unhealthy check. A restored release is now confirmed when it starts, as
usual; only the failed update itself stays unconfirmed until you close the run with
`bun run update abort <note>`. An unreadable file among the run journals no longer hides the open
run either.
