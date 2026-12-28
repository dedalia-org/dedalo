---
title: The indexation count of a whole branch works for a country-sized thesaurus.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
---
With `"show_data": "children"` in a thesaurus list, the count of a term with more than about 21,800 descendants failed,
and the level of the tree that held the term did not open. The count now works for branches of any size the tree can
read. Opening the list behind the count still has a limit: 2,048 terms.
