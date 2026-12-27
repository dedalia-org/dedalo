---
title: Servers that share a media folder take over the files of one that stopped.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
wc:
---
When two servers run as different users of one group and one of them was killed while it worked on a file, the
other could never work on that file again. The lock files are now writable by the group. Files left by the
previous version keep their old permissions: delete the ones of a stopped server by hand if the log names them.

After restoring only the database, *Reconcile status* (`counters_media`) now also counts the deleted media files,
so a new record never gets the number of a deleted one whose files are still kept.
