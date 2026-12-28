---
title: Previewing an auction or journal page can no longer freeze the server; a page too large or too deeply nested is refused with a message instead.
type: fixed
audience: user
date: 2026-12-13
breaking: false
wc: WC-2026-12-13-harvest-page-weight-bounds
---
The coin acquisition and bibliography acquisition tools read the auction or journal page you paste or point them at. A page whose elements were nested inside one another could keep the whole server busy for minutes, for every user, from one preview of a page of a few hundred kilobytes. Each page is now weighed as it is read: a page with more than 200 000 elements, elements nested more than 128 levels deep, or a structure that would take too much work to read is refused with a message saying why, and nothing else waits on it. A card nested inside another card is no longer read as a second lot. The bibliography tool's pasted-page preview now refuses a page over 20 MiB, as the coin tool already did, and both of its previews show at most 200 publications (the most one import accepts), saying how many more the page held. A real catalogue or journal page is far below every limit; an administrator can raise them (`DEDALO_HARVEST_HTML_MAX_NODES`, `DEDALO_HARVEST_HTML_MAX_DEPTH`, `DEDALO_HARVEST_HTML_WORK_FACTOR`).
