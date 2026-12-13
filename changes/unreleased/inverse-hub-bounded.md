---
title: Opening a record that very many records point at no longer stalls the server.
type: fixed
audience: user
date: 2026-12-13
---
The Relations field of a record pointed at by more than 10,000 records (a project, a widely used thesaurus term) now reads only the first page of those links and shows the total as "N+" instead of counting every one. A list column showing such a field lists its first 500 linked records and then how many exist. An export refuses a record pointed at by more than 10,000 records instead of reading them all; use the Relations panel to page through them.
