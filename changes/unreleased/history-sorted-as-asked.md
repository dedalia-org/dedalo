---
title: A request for the history sorts by the column it names, or is refused.
type: fixed
audience: developer
date: 2026-12-23
breaking: false
wc: WC-2026-12-23-tm-order-applied-or-refused
---
A read with `sqo.mode: 'tm'` ignored an `order` with no path, with a `column`, or with more than one key, and answered
sorted by the row id. `column` now works (`{"column": "section_id"}` is the id of the record the row belongs to), and an
order that cannot be applied is refused with `search.invalid_sqo`. See [order](./api/sqo.md#order).
