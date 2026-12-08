---
title: Searches no longer reveal records from other projects, and several filters that failed or matched the wrong records now work.
type: security
audience: user
date: 2026-12-06
wc: WC-2026-12-06-search-row-identity-keys
---
A "duplicated values" search compared your records against every record of the section,
including records of projects you cannot see, so it could reveal what those records hold. It
now compares only against records you can read. Sorting a list by a whole storage column, which
ranked rows by fields you may not read, is now refused.

Several filters also gave wrong answers. "Has children" and "is indexed" matched a record when a
record of another section had the same number. Searches over sections stored in different
tables skipped the later tables. The root user appeared in some combined lists. These searches
now match the right records.

Some filters stopped a whole list with an error: one old non-numeric value in a number field,
an extreme year in a date filter, a very large record number, or a long path through related
records. They now return no match, or a clear message about the value. Short years such as 25
in History and Activity date filters no longer mean 1925 or 2025. Opening a record from a link
no longer waits a long time while the server works out its position in a saved list.
