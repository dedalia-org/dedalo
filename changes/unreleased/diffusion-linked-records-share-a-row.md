---
title: In published texts, each linked person keeps their own name when another has none.
type: fixed
audience: admin
date: 2026-12-25
breaking: true
wc: WC-2026-12-24-diffusion-composed-cells
---
A published column that writes several linked records with one pattern paired their values by position. In a coin whose
publication has three authors, the second without a first name, *surname, name* came out as
*"Ruiz, Ana | Gomez, Luis | Gil"*: each name after the missing one stood beside the wrong person, and when only one
name was left it was repeated beside everybody.

Each value now stands beside the values of its own record: *"Ruiz, Ana | Gomez | Gil, Luis"*. A value of the record
above, such as the title of the publication, is repeated beside each of its authors and only there. The rule is the
same for the records a column links directly.

**Publish again** the sections whose columns use `text_format` or `parser_map::custom` over linked records: the
published tables keep the old texts until then. See
[which values share a row](./diffusion/parsers.md#which-values-share-a-row).
