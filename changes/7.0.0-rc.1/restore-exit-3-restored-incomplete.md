---
title: "scripts/restore.ts exits with 3 when the database WAS restored but the step after the swap failed, and with 4 when the swap failed half-way."
type: changed
audience: admin
date: 2026-12-11
---
The swap of the restored copy into place is the point of no return. If anything failed after
it (the reconcile, the restore report), the command used to say the restore had failed while
the live database already held the restored dump, and `--drop-previous` could already have
deleted the old database. Now the command ends with exit status `3` and the error
`recovery.restored_report_incomplete`, whose message starts `RESTORED, REPORT INCOMPLETE`:
it names the database that holds the restored dump, keeps the previous database (whatever
`--drop-previous` said) and names it, and says that maintenance mode stays on. The previous
database is only dropped after the restore report is written.
Exit status `4` (error `recovery.swap_incomplete`) means the swap failed half-way: the restored
database could not take the name and the previous one could not be renamed back, so no database
holds the name now; the message names both kept databases so you can rename one by hand.
Exit status `1` still means nothing was swapped. See Backup and restore for the full list.
