---
title: Opening the indexation list of a heavily referenced record no longer stalls the server.
type: fixed
audience: user
date: 2026-11-28
breaking: false
wc: WC-2026-11-28-relation-index-pool-dump-linear
---
A record that many other records point at (a place or a person indexed hundreds of times) shows
those records in its indexation list. Reading a large page of that list made the server repeat
every row already sent once per row, so a page of a thousand references could grow to millions
of entries and keep the server busy, or exhaust its memory, for every user. Each referencing
record is now sent once. The list shows the same rows, columns and totals as before.
