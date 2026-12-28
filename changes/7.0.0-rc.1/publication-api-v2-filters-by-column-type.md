---
title: A Publication API v2 filter reads its value by the type of the column.
type: fixed
audience: developer
date: 2026-12-23
wc: WC-2026-12-23-publication-api-v2-filters-by-column-type
---
Filtering a date column by year (`filter[date][gte]=1936&filter[date][lte]=1939`) now returns the records of those years; before, it returned none. A year or a month stands for the whole period. `true` and `false` work on numeric columns, where `true` used to return the false rows. In a batch, a list given to `in` or `not_in` is one list. A value the column cannot hold is refused with a `400` that names the form expected.
