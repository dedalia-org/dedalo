---
title: A tool's temporary field or a search field can no longer reveal data of a record the user may not open.
type: security
audience: developer
date: 2026-12-13
breaking: false
wc: WC-2026-12-13-get-data-record-address
---
A temporary (tool) field and a search field address no record, but a hand-built request naming a
record id still had some data computed from that record: an info widget's totals, the list of
records pointing at it, its original language, or the ids a portal's fixed filter reached from it.
They now read nothing from the named record. A section's edit view also took a nested field's
original language from the wrong record; it now uses the record the field was shown for.
