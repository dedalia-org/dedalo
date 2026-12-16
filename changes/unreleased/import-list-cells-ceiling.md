---
title: A CSV cell holding a very long list (portal ids, dates, links) can no longer exhaust the server's memory.
type: security
audience: admin
date: 2026-12-16
---
A CSV cell such as `1,2,3,…` for a portal, `a|b|…` for dates or ` | `-separated links counted as one value against the import limit, but the import built one object per item: a single cell of a 64 MB file could make even the read-only "Validate" step build millions of objects and stop the server. Every item of such a list now counts against the import limit (`DEDALO_IMPORT_MAX_UNITS`) before the list is split, exactly as the values inside a JSON cell already did, so an oversized list is refused with the import's usual message and nothing is imported. "Validate" also no longer checks the values of a column whose mapping it has already rejected.
