---
title: "CSV import: a record number above the limit inside a cell is refused with its own message, and the rest of the row is imported."
type: fixed
audience: user
date: 2026-11-27
breaking: false
wc: WC-2026-08-27-csv-ingest-refusals
---
A portal (or other relation) cell, or a link cell's label number, that carried a record number
above 2147483647 used to make the whole row fail with a database message ("value … is out of
range for type integer"). Now only that cell is refused, with a message in your language naming
the value and the limit; the field keeps its previous value, and the row's other cells and the
other rows are imported. The check step lists such cells before anything is written.
