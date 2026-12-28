---
title: The Publication API v2 limits how far `offset` reaches.
type: changed
audience: developer
date: 2026-12-22
wc: WC-2026-12-22-publication-api-v2-offset-cap
---
An `offset` above 100000 is refused with a `400`, because the database has to read every row it skips. The `next` link is absent on the last page the limit allows. To read a longer table, ask for ranges of `section_id`, as the manual shows.
