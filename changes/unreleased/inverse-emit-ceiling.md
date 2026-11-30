---
title: Opening a record that many records point to no longer loads every one of those links at once.
type: fixed
audience: user
date: 2026-11-30
wc: WC-2026-11-30-inverse-emit-ceiling
---
The Relations field in a record's information block listed every link pointing to the record.
For a project, a thesaurus term or a mint used by hundreds of thousands of records, opening that
record could stall the server. The field now shows the first 500 links and the total number; the
Relations panel still pages through all of them.
