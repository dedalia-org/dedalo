---
title: A thesaurus table missing from a publication no longer empties the terms of the Publication API v2.
type: fixed
audience: admin
date: 2026-12-23
---
When `AV_THESAURUS_TABLES` listed a table that was not published, an audiovisual fragment came back with no terms at all. The other tables are now searched, and the log names the missing one once.
