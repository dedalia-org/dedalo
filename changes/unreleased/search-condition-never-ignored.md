---
title: A search condition the field cannot answer is refused, instead of being ignored and listing every record.
type: fixed
audience: user
date: 2026-12-23
breaking: false
wc: WC-2026-12-23-search-leaf-applied-or-refused, WC-014
---
Some conditions were dropped without a word, and the list, the count, an export or a bulk tool then worked on the whole section as if it were filtered. Now every condition is applied, or the search answers an error that names the field. An empty box still filters nothing.

These searches now answer what they say:

- **Exact text of several words.** `=Casa del Mar`, `==Casa del Mar`, `!=Casa del Mar` and `'Casa del Mar'` compare the whole value. They were cut into words and found nothing.
- **"Not empty" and "empty"** chosen in the operator box with no value, on number, email, IRI and JSON fields. "Empty" on dates and links also finds the records that hold no date or no link at all.
- **Durations.** 45 days or 18 months can be searched, and "greater than" / "less than" compare durations.
- **Date ranges.** The end date counts: with both dates typed, every range that overlaps them; with only the end date, the ranges that start no later than it.

See [the search reference](./api/sqo.md#q_operator).
