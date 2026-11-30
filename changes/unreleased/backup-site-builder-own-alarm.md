---
title: A failed site-builder backup now raises its own alarm, which names the failing unit and stays until that backup succeeds.
type: fixed
audience: admin
date: 2026-11-30
---
The site-builder backup (`--backup-site-builder`) runs as root in its own unit, but its failure raised the instance's backup alarm. That alarm quoted the journal of `dedalo-backup@<i>`, which showed every store succeeding, told the operator to restart that unit, and was erased by the instance's next successful backup while the site-builder store kept failing. The store now has its own alarm unit, `dedalo-backup-site-builder-alert@<i>`: its `BACKUP_FAILED`, in `/var/lib/dedalo-install/backup/<i>/`, names and quotes `dedalo-backup-site-builder@<i>`, and only a successful site-builder run removes it. Run `--refresh-units` to install the new unit.
