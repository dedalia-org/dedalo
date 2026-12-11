---
title: The database backup an unfinished code update tells you to restore is no longer deleted by the nightly backup's retention.
type: fixed
audience: admin
date: 2026-12-11
---
A code update records the backup a database restore would use: the newest proven dump in the
backup folder, usually one of the nightly dumps. The nightly backup keeps only a set number of
recent dumps and deletes older ones, so while an update that stopped in `NEEDS_DB_RESTORE` waited
for a person, its named dump could be deleted after that many nights — and the instructions then
pointed at a file that was gone. The update now gives that dump its own name,
`update_runs/<run id>/<dump name>` below the backup folder (a hard link, so no second copy of the
data where the filesystem allows it), and records that path. The nightly retention never touches
it. It is removed when the next update run takes its backup. See
[Updating code: options](./administration/updates/updating_code_options.md).
