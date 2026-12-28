---
title: Only the superuser can start a database backup from the maintenance panel.
type: changed
audience: admin
date: 2026-12-11
wc: WC-2026-12-11-panel-backup-superuser-door
---
"Make backup" in the maintenance panel starts a full copy of the live database that runs
until it ends, on the same two-slot queue the updates use. Any delegated maintenance admin
could start any number of them, which kept the superuser's update waiting for hours and could
fill the backup disk. The button is now the superuser's, like the other operations that use
shared resources; other maintenance admins can still see the list of backups. The nightly
backup is not affected.
