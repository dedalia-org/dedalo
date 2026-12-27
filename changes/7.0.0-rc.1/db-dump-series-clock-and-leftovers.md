---
title: The nightly database backup no longer loses its history after the clock ran ahead, and cleans up after failed runs.
type: fixed
audience: admin
date: 2026-12-11
---
The nightly job keeps the newest dumps by the date in their file names. If the host's clock had once run ahead, the dumps written then carried future dates. They took every place the job keeps, so each run deleted the previous real dump and only one real dump remained. Dumps dated later than the clock at the time of the run are now left out of that count. They are kept, the run names them in a warning in the journal, and they rejoin the series once the real date passes theirs. A dump the job was killed while writing is removed when the job is stopped, and a damaged one that a later run set aside as `.orphaned` is removed by the run after that, so these files no longer pile up. The job also no longer says that it never deletes dumps: a file you copy into the backup directory under the nightly dumps' own name is pruned with them, so keep a dump you want under another name. See [Backup › How long the database dumps are kept](./administration/backup.md#the-nightly-backup).
