---
title: MARC21 and RDF/XML imports read files in linear time.
type: security
audience: admin
date: 2026-12-05
wc: WC-2026-12-05-import-parser-decode-bounds
---
A crafted MARC21 file could make one record decode the same bytes thousands of times and use
gigabytes of memory, and some RDF/XML files took time that grew with the square of their size.
Both importers now read a file in time proportional to its size. A MARC21 record whose directory
points at more data than the record holds, or that carries more than 50 000 subfields, is now
reported as an error for that record; the other records of the file import as before.
