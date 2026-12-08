---
title: Searching the Id field with a number too large for a record id no longer breaks the list.
type: fixed
audience: user
date: 2026-11-28
breaking: false
wc: WC-2026-11-28-section-id-int4-bound
---
Typing a very long number in the Id filter (for example `5...99999999999` or `=99999999999`) made the
search fail with an internal error, and because the filter is remembered, the list kept failing every
time it was opened. Such a number is now answered like any other: an equal-to or from-value search
past the largest possible record id finds nothing, an up-to or not-equal search finds every record,
and a list of ids simply ignores the ones that cannot exist.
