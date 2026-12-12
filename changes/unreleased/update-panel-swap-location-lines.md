---
title: The update panel shows, before you press Update, the backup-folder problems that used to stop the update only after the database backup check.
type: fixed
audience: admin
date: 2026-12-11
wc: WC-2026-12-11-update-status-swap-location-lines
---
Two problems with where a code update puts the previous code were found only after the update
had turned maintenance mode on and waited for the database backup check: a code-backup folder
that the rollback services do not read, and a folder the server's user cannot write. The panel
said **Ready** over both. It now shows them as two lines, **Backup folder the rollback services
read** and **Folders the update writes**, and is not ready while either is blocked.

The rollback services of a host set up by hand (the single-unit set) also read only
`<install>/../backups/code`. Setting `DEDALO_BACKUP_PATH` in `../private/.env` on such a host
moved the restore point where they never look, with no warning: a new release that did not
start stayed down. That is now refused, as it already was on installer instances. **Action:**
delete any `DEDALO_BACKUP_PATH` line from `../private/.env`; to keep restore points on other
storage, mount it at `<install>/../backups/code`. When the code-backup folder is not writable,
the message now says only that: give the folder to the server's user.
