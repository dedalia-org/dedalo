---
title: Importing one media file into many matched records no longer holds those records locked while reading the file's date.
type: fixed
audience: admin
date: 2026-12-16
---
When a file imported by name matched several records and the import form filled a date from the file, the import checked every record's values inside one database transaction and, inside it, read the file's capture date once per record with an external program. The records stayed locked for the whole time, so a curator saving one of them waited, sometimes for minutes. The date is now read once per file, before any record is locked, and the same reading serves every matched record.
