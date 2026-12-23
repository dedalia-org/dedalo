---
title: The Time Machine applies the search to the history of one record and to the deleted records.
type: fixed
audience: user
date: 2026-12-23
breaking: false
wc: WC-2026-12-23-search-leaf-applied-or-refused
---
A search made inside the history of a record, or in the list of deleted records, was ignored: every row was shown and counted. It now narrows both. A user who may not read every value in that history cannot search it by value: the search is refused, because a match would reveal what the list hides.

For API clients: a `column_name` condition the Time Machine does not apply is refused (`search.invalid_sqo`). It used to be ignored, and the answer was the whole history.
