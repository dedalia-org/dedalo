---
title: A large CSV import no longer exhausts the server's memory
type: security
audience: user
date: 2026-12-13
wc: WC-2026-12-13-csv-plan-chunked-report-bounded
---
The CSV import prepared every row of a file before writing the first one, so a big file — or
one made of millions of blank lines — could use several gigabytes and stop the server for
every user. It now prepares and writes the rows a small batch at a time, letting other
requests run between batches, and still refuses a file whose problems concern the whole file
before anything is written. Blank rows are skipped and counted in one note, and the report
lists the first 100 rows skipped for a missing or unreadable `section_id`, then how many more.
