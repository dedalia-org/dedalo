---
title: The "duplicated values" search (!!) no longer counts records the user cannot see, and oversized searches are refused.
type: security
audience: user
date: 2026-12-11
wc: WC-2026-12-11-duplicate-aggregate-and-term-budget
---
A user who could not see every record could still learn that a value was duplicated in records hidden from them. The `!!` search operator did not apply their project restriction in two cases: when it was not the first word of a split search, or when the search named another section or none. Each section of the list is now restricted by its own rules, whatever the search names. A search can hold at most 100 `!!` conditions. A search with more than 1 024 search words in all is refused with a clear message, so that one request can no longer make the server build an enormous query.
