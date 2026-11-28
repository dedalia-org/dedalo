---
title: Importing the same Zotero or MARC21 file twice at once no longer creates duplicate records.
type: fixed
audience: user
date: 2026-11-28
breaking: false
wc: WC-2026-11-28-import-identifier-claim
---
When the same export was imported twice at the same time (two background imports running
together, for example), both runs could create a record for the same Zotero key or MARC21
control number. After that, every import that carried that identifier was refused as ambiguous
until the two records were merged by hand. Each run now checks the identifier again just before
it creates a record, and waits for any other import that is writing the same identifier. The
second run updates the record the first one created. A Zotero item whose call-number names a
record, while its key now belongs to another record, is refused and reported instead of
giving the key to a second record.
