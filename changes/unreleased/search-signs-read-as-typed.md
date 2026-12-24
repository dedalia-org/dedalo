---
title: A record is found by its own title when the title holds a dash or an equals sign.
type: fixed
audience: user
date: 2026-12-23
breaking: false
wc: WC-2026-12-23-search-leaf-applied-or-refused
---
Searching `Museo Nacional - Sala 3` read the dash as "does not contain" and left out the very record with that title. A sign that stands alone inside a text is now part of the text. A dash glued to a word (`-word`), or at the start of the text, still excludes.

Other signs that were read as something else:

- "Different from" with an asterisk (`!=*museum*`) on a link or JSON field ignored the asterisk. It now leaves out what `*museum*` finds.
- In the record id box, `!=5` lost its `!` and searched for 5. The sign is kept, and "different from" is listed among the field's operators.
- `!=3,5` or `>=3,5` on a record id, or on a number column of the Time Machine, searched for 3 or 5. Two operators in one number are now refused with a message.

A quoted word inside a longer text (`Moneda 'Roma' plata`) and an asterisk between spaces (`Dinar * RIC 25`) are part of the text too. The whole text between quotes still asks for the exact value.
