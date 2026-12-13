---
title: Restoring a large archive no longer runs out of memory, and a stopped restore can be resumed.
type: changed
audience: admin
date: 2026-12-13
wc: WC-2026-12-13-archive-restore-chunked-resumable
---
Archive extraction, verification and restore used to load a section's whole records file — and
restore wrote every record in one database transaction — so a catalogue-scale section could exhaust
the server's memory. Files are now read a line at a time, and records are written in batches of 500
that are committed one by one (the Users and Profiles sections still in one go). If a restore stops
while writing records — because a record is refused, or the process ends — the batches already
written stay and the command says so: fix the cause and run the same restore again, and it carries
on where it stopped.
