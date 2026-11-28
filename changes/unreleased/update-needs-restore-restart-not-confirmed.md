---
title: A restart no longer confirms an update that is waiting for a database restore.
type: fixed
audience: admin
date: 2026-11-28
breaking: false
wc: WC-2026-10-30-update-run
---
When an update run ended in `NEEDS_DB_RESTORE` and the server restarted before anyone acted (a
reboot, an out-of-memory restart), the new code booted, confirmed the update as healthy, pushed its
Publication API to every publication host, pruned older restore points and stopped reporting the run
in `/health`. Now the restart leaves the update unconfirmed: the rollback sentinel stays
`needs_restore`, `/health` keeps the run, and nothing is pushed or pruned, until you restore the
database (or repair it forward) and close the run with `bun run update abort <note>`. The sentinel
also records which run marked it.
