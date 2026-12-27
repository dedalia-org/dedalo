---
title: The search boxes of numbers and record ids keep what you type.
type: fixed
audience: user
date: 2026-12-24
breaking: false
wc: WC-2026-12-23-search-leaf-applied-or-refused
---
- Number: `-10...-5` became `-10...5` and `...-5` became `...5`, so the list held records nobody asked for; `!=5` searched for 5. Negative limits and operators are kept, and "different from" (`!=`) is listed in the field's help.
- Record id: a list, a range or a comparison pasted from a spreadsheet, which ends in a line break, searched for its first number only. The whole text is read. A single cell pasted after an id is one more id (`1,2` and a cell with `5` give `1,2,5`); it was joined to the last one (`1,25`). Pasted after an operator or a range it is its limit (`>=` gives `>=5`).
