---
title: The assistant's exact, empty and not-empty filters work on date and number fields, and find-or-create no longer returns another record.
type: fixed
audience: developer
date: 2026-12-23
breaking: false
wc: WC-2026-12-23-search-leaf-applied-or-refused
---
`eq`, `empty` and `not_empty` in `dedalo_search_records` and `dedalo_count_records` were ignored on date and indexation fields, and `eq` on a number compared with 0. `dedalo_find_or_create` could then return a record that did not match. The filters now apply to every kind of field, or the call is refused with the reason: text on a number or date field, or a value on a link field.

A date, a number or a web address given as plain text is now stored in the field's own shape. A date sent as text was stored in a form no search could find, so every find-or-create of it made one more record. On a date, `eq` matches the whole period named: `1936` matches any day of 1936.
