---
title: Propagating or importing one value into many records no longer gives later records the first record's item ids.
type: fixed
audience: user
date: 2026-11-30
---
When the same value was written to several records in one run — *Propagate component data*
with *add* or *replace*, a CSV import, a cache update — the save of the first record stamped
its new item id (and, for dates, the computed time) onto the shared value. Later records then
stored that id again: two dates with the same id in one record, so removing or editing one of
them hit both. Every save now works on its own copy of the value it is given, and each record
receives ids from its own counter.
