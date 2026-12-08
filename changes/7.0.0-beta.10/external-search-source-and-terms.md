---
title: Searches in external catalogues now check that the field belongs to the record type it names, and limit the length of the search.
type: security
audience: admin
date: 2026-12-06
wc: WC-2026-12-06-external-search-source-and-terms
---
A user could run a search in an external catalogue (such as Zenon) through a field they had no
access to, by naming it under a system section that grants access to everyone. The field must now
belong to the section named in the request.

A search also accepts at most 256 terms and 65 536 characters in all. A longer search is refused
with a message instead of being sent to the external service.
