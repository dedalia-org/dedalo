---
title: Moving a section to another table no longer drops its records from text search and the related-records index.
type: fixed
audience: admin
date: 2026-12-17
breaking: false
---
**Maintenance → Move to table** moves a section's records to another matrix table. Both
the text-search store and the related-records (inverse) index identify a record by its
section and id, not by its table. The move inserted each record into the new table and
then deleted it from the old one, and that deletion also removed the record's search and
index entries. After a move, the section's records stopped matching text searches, and
no other record listed them as related, until each record was saved again.

The move now rebuilds both stores for the moved records in the same transaction. If you
moved a section with an earlier version, saving a record rebuilds that record's
entries.
