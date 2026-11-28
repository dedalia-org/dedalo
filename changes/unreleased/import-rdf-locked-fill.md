---
title: Importing RDF no longer overwrites a field someone saves at the same moment.
type: fixed
audience: user
date: 2026-11-28
breaking: false
wc: WC-2026-11-28-import-rdf-locked-fill
---
The RDF import writes a value into a record only when that field is empty. It checked the
field first and wrote it later, so a choice someone saved on the same record in between was
replaced by the imported one, and a text saved in between got the imported text added
beside it.

The import now waits for any edit in progress on the record and checks the field as it
stands: a value saved meanwhile is kept, and the import writes nothing into that field.
