---
title: Opening a thesaurus term indexed very many times no longer stalls the server.
type: fixed
audience: user
date: 2026-12-17
---
The indexations field of a term indexed by more than 10,000 records reads only the page it shows. It no longer counts every indexation on each paint and page turn. For such a term the paginator shows at least 10,000 and grows as you page, instead of the exact count; every indexation stays reachable.
