---
title: A record created while an archive restore runs can no longer be replaced by an archived record.
type: fixed
audience: admin
date: 2026-12-16
wc: WC-2026-12-13-archive-restore-chunked-resumable
---
A restore writes records in batches. A record someone created between two batches could take the
number of an archived record not yet written; the restore then stopped, and running it again with
`--on-existing-record overwrite` replaced that person's new record with the archived one, silently.
The restore now reserves the archive's record numbers before writing any record, so a record created
meanwhile gets a number above them. And a resumed restore never replaces a record that did not exist
when the restore first started, whatever the options: it stops and names the record. See
[Exporting data](./using/exporting_data.md).
