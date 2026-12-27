---
title: CSV import checks no longer let one cell, one row or one file name exhaust memory
type: security
audience: user
date: 2026-12-13
wc: WC-2026-12-13-csv-door-bounds
---
A CSV cell holding JSON now counts every value inside it towards the import limit
(`DEDALO_IMPORT_MAX_UNITS`), so a single huge JSON cell is refused before it is read instead of
using gigabytes. Reading a file costs far less memory than before. Checking a file reads only the
rows the preview shows, the preview never returns more than about one million characters (a cell
that is cut ends in "…"), and a file named more than once in one request is checked or imported
once, with a note saying so. Column headers that cannot be an ontology code are left unmapped.

The answer of a check is limited too: it lists the first 100 problems of each file with exact
counts, shortens long values and long column headers, and the files listed together share one
preview of about one million characters. One request can check or import at most 64
files: import a larger set in several parts.
