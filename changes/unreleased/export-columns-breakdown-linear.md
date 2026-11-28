---
title: Exports that spread related values into many columns no longer keep the server busy for minutes.
type: fixed
audience: user
date: 2026-11-28
breaking: false
---
An export with the "columns" breakdown gives every related value its own column. When a field
holds very many related records (for example the index of a heavily referenced term), the export
could mint tens of thousands of columns, and placing each new column in order took longer the
more columns already existed: minutes of server time before the first row. Placing a column now
costs almost nothing however many exist; 80,000 columns are placed in well under a second. The
exported columns, their order and every cell are unchanged.
