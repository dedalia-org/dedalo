---
title: Imports are bounded by how many records and values they hold, not only by file size, and a tool can no longer be asked to check an endless list of targets.
type: security
audience: admin
date: 2026-12-13
wc: WC-2026-12-13-import-ceiling
---
A 64 MB file of blank lines, of empty Zotero items or of tiny MARC21 records held tens of millions
of records in memory before anything was checked. CSV, Zotero and MARC21 imports now count records
and values as they read them, and refuse an import over `DEDALO_IMPORT_MAX_RECORDS` or
`DEDALO_IMPORT_MAX_UNITS` with a message that tells you to split the file; nothing is imported. A CSV
whose header is wider than `DEDALO_TABLE_MAX_COLUMNS` is refused before its columns are looked up.
MARC21 files are read one record at a time, and a record longer than the 99 999 bytes the format
allows is reported on its own. The permission check of a tool request reads its list of targets one
at a time, checks each distinct target once and refuses a list that is too long. The import files
tool's processor action now always works on the user's own uploaded file. See
[importing data](./using/importing_data.md).

Wire contract: `WC-2026-12-13-import-ceiling`.
