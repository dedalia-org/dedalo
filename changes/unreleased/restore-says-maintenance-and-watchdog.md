---
title: A failed restore now says it left maintenance mode on, and the restore steps start the watchdog timer again.
type: fixed
audience: admin
date: 2026-11-30
---
The restore door switches maintenance mode on before it restores. When it then failed, for example because the database role lacked `CREATEDB`, it said only that the database was untouched, and the instance stayed in maintenance with no word of it. Its message now says maintenance mode is on and how to switch it off. The documented restore order stops the watchdog timer, but it never started it again, so after a restore a failed code update was not rolled back until the next reboot. [Backup › Restore a backup](./administration/backup.md#restore-a-backup-for-the-work-system) now starts the engine and its timer, and `scripts/restore.ts` prints that command when it succeeds.
