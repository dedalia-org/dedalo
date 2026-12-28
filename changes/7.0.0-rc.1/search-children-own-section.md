---
title: A search with 'Children' no longer selects unrelated records.
type: fixed
audience: user
date: 2026-12-23
---
When a branch of one thesaurus hung under a term of another, searching that term with *Children* also listed records
of the searched thesaurus that only shared a number with the terms of the branch. *Delete found records* and the
propagate tool worked on that same list. The search now takes each term with its own section, so only terms of the
branch are found. See [recursive children](./api/sqo.md#children_recursive).
