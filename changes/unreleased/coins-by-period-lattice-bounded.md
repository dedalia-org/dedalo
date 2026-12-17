---
title: The coins-by-period summary of a period thesaurus with shared parents no longer stalls the server.
type: fixed
audience: user
date: 2026-12-17
breaking: false
wc: WC-2026-11-12-numisdata-widgets-locator-law, WC-2026-11-28-locator-id-int4
---
The coins-by-period summary lists a period once for every path that leads to it from the top of the thesaurus. A thesaurus where terms share parents level after level has a number of paths that doubles at each level, and opening a record with the summary could stall the whole server. The summary now gives the same result as before, reads each period's label once, and is refused with a clear error when the thesaurus has more than 200 000 paths. A record id too large to exist in a coin list or a sibling order no longer makes the read fail.
