---
title: A publication field built from a map template can no longer grow past its column and crash the publication.
type: fixed
audience: admin
date: 2026-12-18
wc: WC-2026-12-18-diffusion-map-custom-weight
---
A field published with a map template repeats a value that has only one entry once for every entry
of another (one surname next to many names). One record's data could make such a field gigabytes
long, and the publication process ran out of memory, then repeated the same records on every
restart. Each such field is now limited, while it is being built, to the most its database column
could store: 64 KiB for a text column, 16 MiB for a medium-text column, four bytes per character
for a varchar column, or 16 MiB when no column limit applies. A record whose field would pass it
is held back with a message naming the limit. Its previous publication stays,
and the rest of the run publishes. Shorten the record's data or the template, and the next run
publishes it.
