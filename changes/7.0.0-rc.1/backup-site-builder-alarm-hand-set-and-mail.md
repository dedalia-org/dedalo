---
title: Site-builder backup failures raise their own alarm on hosts set up by hand, and are mailed again.
type: fixed
audience: admin
date: 2026-12-11
breaking: true
---
On a host that uses the single-unit reference set from `deploy/`, a failed site-builder backup raised the instance's backup alarm. That alarm was erased by the instance's next successful backup while the site-builder store kept failing, and it copied a root unit's journal into a file the service user owns. The store now has its own alarm unit, `dedalo-backup-site-builder-alert.service`, which runs as root and writes `BACKUP_FAILED` into `/var/lib/dedalo/backup-site-builder/`. Only a successful site-builder run removes it. In 7.0.0-beta.10 the installer's site-builder alarm also stopped mailing failures, because the mail address was set on another unit. Every backup alarm now reads one mail setting: `DEDALO_BACKUP_MAILTO=…` in `/etc/dedalo/backup-alert.conf`, owned by root. **Action:** if you set the address with `systemctl edit dedalo-backup-alert@.service`, also write it to that file, or site-builder failures are not mailed. Then run `--refresh-units` for each instance. On a host set up by hand, install `deploy/dedalo-backup-alert.sh` and the units again, including the new `deploy/dedalo-backup-site-builder-alert.service`. See [Backup › The nightly backup](./administration/backup.md#the-nightly-backup).
