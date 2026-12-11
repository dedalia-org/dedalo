---
title: Sorted lists over several sections, or sorted by a related record's id, no longer repeat or skip records between pages.
type: fixed
audience: user
date: 2026-12-11
wc: WC-2026-12-11-search-bounds-and-identity
---
Some sorted lists could show a record on two pages and leave another one out. This happened in a list over several sections that share storage (several thesauri, for example) sorted by a column where records tie, and in a list sorted only by a related record's id. Records that tie are now always kept in the same order, so the pages split the list exactly. A list sorted by a date no longer fails for everyone because one record stores an out-of-range date: that record now sorts last.
