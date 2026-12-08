---
title: CSV imports now report and stamp each row by what was actually written, and refuse dataframes that point into another section.
type: fixed
audience: user
date: 2026-12-06
wc: WC-2026-12-06-csv-import-row-verdict
---
When a CSV import carried the "modified by" / "modified date" columns but those cells were
refused, the changed records kept their previous editor and date. Now the file's values are kept
only when they are actually written; otherwise the record shows who imported it and when. If only
one of the two is written, it is kept and the other is filled in by the import.

A row whose every column was refused is no longer counted as updated; the report lists it as
ignored. A file whose dataframe data names a field of another section is refused as a whole,
before anything is written.
