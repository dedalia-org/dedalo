---
title: Search conditions that were read in part are applied, or refused with the reason.
type: fixed
audience: user
date: 2026-12-24
wc: WC-2026-12-23-search-leaf-applied-or-refused
---
- `=museo*` on a text field finds what begins with *museo*, as `museo*` does. It found nothing.
- A value written beside `!*` (empty) or `!!` (duplicated) is refused. It was ignored, and the list showed every empty
  or duplicated record.
- The *Value* search of the Time Machine finds a text that holds a backslash or a double quote.
- An hour in a date condition on the *When* column of the activity log and the Time Machine is applied.
- In a thesaurus picker limited to some terms (for example, those usable in indexing), a term with no children is
  limited too.
