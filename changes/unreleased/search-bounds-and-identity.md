---
title: Searches that named an impossible date, an enormous number or a malformed relation no longer fail the whole list, and paged multi-section lists no longer repeat or skip records.
type: fixed
audience: user
date: 2026-12-11
wc: WC-2026-12-11-search-bounds-and-identity
---
Several searches made the whole list fail with an internal error: a Time Machine or Activity date naming a day its month does not have (30 February), a very distant year searched by day, a number with tens of thousands of digits, or a relation-children search whose value was not a valid record reference. Each is now refused with a clear message saying what is wrong. Sorting by the id of a related record now sorts by that record's id (it sorted by the listed record's own id, and two id sorts in one list failed). A list over several sections stored in the same table (several thesauri, for example) could show the same record on two pages and never show another: its default order now separates records that share an id. Searching the same section several times over, or with thousands of relation values, no longer multiplies the permission checks.
