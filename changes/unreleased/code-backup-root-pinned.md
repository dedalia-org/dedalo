---
title: A code update is refused when DEDALO_BACKUP_PATH would hide its restore point from the rollback units.
type: fixed
audience: admin
date: 2026-11-30
---
On an instance the installer set up, the rollback and watchdog units look for the previous tree and the pending-update marker in one pinned directory, `<install>/../backups/code`. They never read `.env`. Before, setting `DEDALO_BACKUP_PATH` moved the restore point somewhere else. A new release that never came up then stayed down, because both units found nothing to roll back. A code update or a code restore on such an instance is now refused before anything moves, and the refusal names the pinned directory. **Action:** if your `.env` sets `DEDALO_BACKUP_PATH` on an installer instance, delete the line. To keep code backups on other storage, mount it at the pinned directory. [Migrating from v6](./install/migrating_from_v6.md) and [Upgrading](./install/upgrading.md) no longer tell you to set the key.
