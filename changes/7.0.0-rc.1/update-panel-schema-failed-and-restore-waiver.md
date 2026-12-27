---
title: The code update panel reports a migration failure that is never rolled back, and the restore dialog offers the backup waiver when the backup has aged.
type: fixed
audience: admin
date: 2026-12-11
---
When a new version failed its database migration without changing the database and the
automatic rollback did not come, the update panel kept waiting for ever. It now reports the
failure when the wait ends. The restore dialog decided whether to offer the "without a recent
database backup" option from the state the panel had when it was opened; a backup that aged
meanwhile was refused by the server with no option on screen. The dialog now checks again when
it opens and before it sends the restore.
