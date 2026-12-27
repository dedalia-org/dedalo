---
title: A destructive maintenance operation now refuses on a version ordered out, and a queued one checks its rules again when it starts.
type: fixed
audience: admin
date: 2026-12-17
breaking: false
---
When an update run fails after the code swap, it orders the new version out and the
previous one is put back. In that window **Update data**, a `move_*` transform, the
hierarchy reset and the dd_ontology recovery still ran on the version being rolled back,
so the previous code could come back over a database already moved to the new data model.
They are now refused (`rollback_ordered`), as is any of them while a database restore is
still owed (`restore_pending`). The code restore stays open: it is the remedy.

A destructive operation that runs as a background job waits in the maintenance queue. It
now checks every rule again when it starts — maintenance mode, the database backup (or
its waiver), no update run or open order — so a job queued before maintenance was lifted
no longer runs on a live installation.
