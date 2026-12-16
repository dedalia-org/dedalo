---
title: Sorting the Time Machine by Value no longer ranks fields the user cannot read.
type: security
audience: admin
date: 2026-12-16
wc: WC-2026-12-13-tm-value-filter-secret-free
---
A user allowed to open a section's Time Machine could sort its history by the Value column even when the history included a field their profile cannot read. The value itself stayed hidden, but where the row landed in the sorted list could reveal it, compared against values the user saved themselves. Now such a sort is not applied: the list keeps its usual order (by change id). It is still applied when every listed field is readable, and always for global administrators.
