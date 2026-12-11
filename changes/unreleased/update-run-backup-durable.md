---
title: The database backup an update run names now survives a power cut.
type: fixed
audience: admin
date: 2026-12-11
---
An update run keeps its own name for the database dump it adopted, under
`update_runs/<run>/` in the backup directory, and its journal names that file. The journal
was written durably, but the file's own name was not: after a power cut at the wrong moment
the journal could point a human at a restore file that was not there. The new directories,
the hard link and — where the filesystem refuses a link — the copy are now flushed to disk
before the journal names them; a copy is written beside the final name, checked for size and
only then renamed in.
