---
title: A save can no longer give two values of a field the same id or break a record's id counter.
type: fixed
audience: developer
date: 2026-11-30
wc: WC-2026-11-30-item-id-law
---
Saving a value whose `id` is not a positive whole number within range, or that would leave two
values of the field holding one id, is now refused with `request.invalid_data` and nothing is
written. Before, an id such as 2147483647 was stored and every later new value in that field of
that record failed with an internal error. Linking a newly created record from a portal, and
duplicating a record, now take new ids from the field's counter, so a value never inherits the
qualifiers (role, certainty, IRI label) of one that was removed before it. An update that names an existing value's id without a target now replaces that value instead
of adding a second one beside it.
