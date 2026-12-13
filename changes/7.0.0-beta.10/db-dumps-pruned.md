---
title: The nightly database backup now removes old dumps instead of filling the disk.
type: fixed
audience: admin
date: 2026-11-30
breaking: true
---
Each nightly run writes a full database dump, and nothing ever removed one, so a default install filled its disk in weeks or months, and PostgreSQL on the same disk then stopped writing. After a new dump is verified, `deploy/dedalo-db-backup.sh` now keeps the 14 newest nightly dumps plus the newest dump of each of the last 12 months, and removes the rest. It touches only its own nightly series. Dumps from the maintenance panel, from before a code update, and any other file in the directory are left alone. The installer's units pass `--keep 14 --keep-monthly 12`. The compose stacks pass `DEDALO_BACKUP_KEEP` and 12, and the Docker image updater keeps its own 5 newest pre-update dumps. **Action:** a unit written before this release has no `--keep`. Its runs still make and keep the dump, but they report a failure until you [re-render the units](./install/multi_instance.md#re-rendering-the-units). On a Docker stack the backup loop and the script it runs are files of your checkout (the compose file and `deploy/`), which the image updater never touches: update the checkout to this release, then `ddc up -d` — an image update alone keeps the old loop, which never removes a dump. See [Backup › How long the database dumps are kept](./administration/backup.md#the-nightly-backup).
