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

- **Several values in one condition.** A search sent with several values (`["Isis", "Osiris"]`) finds the records that match any of them; with "different" or "does not contain", those that match none. Only the first value was read. The locators of a relation field are still searched together: the record must hold all of them.
- **Two operators in one condition.** `>` in the operator box with `>=5` in the value is refused; one of the two was ignored. The same operator written twice counts once.
- **Text that holds `=` or `+`.** `a=b` or `C++` are searched with their signs, which were removed. Only one sign at the start is an operator.
- **Duplicated IRIs.** The `!!` operator works on IRI fields; it answered an error.
- **What root did.** Searching a "who" or "created by" column for `root` finds its records.
- **Time Machine.** A range (`5...9`) or a list (`5,9`) of ids is applied.
- **Several sections at once.** A search over sections kept in different tables, such as a section and the activity log, no longer loses the records of one of them.
- **Sorting by two columns.** Records with no value come last in each column.

For API users: a filter group with two operators, an unknown operator, `filter_by_locators_op: "AND"` and an `order` entry that names nothing to sort by are refused, `unaccent: false` compares accents, and a date accepts `==` (same date, same precision). The assistant's "find or create" uses it, so `1936` no longer returns a record dated to a day of 1936.

See [the search reference](./api/sqo.md#q_operator).
