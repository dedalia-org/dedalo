---
title: Importing files no longer overwrites a filename or date someone saves at the same moment.
type: fixed
audience: user
date: 2026-11-28
breaking: false
wc: WC-2026-11-28-import-files-locked-fill
---
The file import writes the original filename and the capture date into a record only when
those fields are empty. It checked the field first and wrote it later, so a value someone
saved on the same record in between was replaced by the imported one.

The import now waits for any edit in progress on the record and checks the field as it
stands: a value saved meanwhile is kept, and the import writes nothing into that field.
