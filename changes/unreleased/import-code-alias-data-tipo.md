---
title: Re-importing a file whose identifier field is an alias no longer creates duplicate records.
type: fixed
audience: user
date: 2026-12-06
wc: WC-2026-12-06-import-code-alias-data-tipo
---
When a MARC21, Zotero or RDF import identified records through an alias field (for example a
virtual section that shows the code through an alias), the import never recognised a record it
had already imported, so every run created another copy. It now finds the existing record and
updates it. Duplicates left by earlier runs are not merged automatically.
