---
title: An uploaded CSV file keeps its own name.
type: fixed
audience: user
date: 2026-12-24
---
The CSV import changed every letter with an accent, every blank and every letter that is not Latin to `_`, so two
files such as `Αθήνα-x.csv` and `Πάτρα-x.csv` took the same name and the second one replaced the first with nothing
said. Files now keep their names. A corrected version of a file already in the list replaces it also when the list
holds its maximum of 64 files. See [CSV import](./using/tools/using_import_dedalo_csv.md).
