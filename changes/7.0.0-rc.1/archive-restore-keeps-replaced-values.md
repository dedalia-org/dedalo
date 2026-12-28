---
title: Restoring an archive over existing records keeps the replaced values in the Time Machine.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
With `--on-existing-record overwrite`, a value that had no history row was replaced and could not be recovered. The state before the restore is now recorded first, in the same transaction.

A restore that is run again after a stop now checks that the records it had already written are still there, and writes the missing ones again. It used to skip them and end as if all was well. A stop while copying the media now says that running the same command again finishes the copy.
