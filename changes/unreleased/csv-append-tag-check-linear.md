---
title: A CSV import in append mode no longer freezes the server on a text cell full of unfinished tags.
type: fixed
audience: user
date: 2026-11-28
breaking: false
wc: WC-2026-09-27-csv-import-append-mode
---
Before appending imported text, the import checks the cell for Dédalo tags. On a long cell holding
many tag openers that never close (for example a long run of `[index-a-1-` or `<img `), that check
could keep the server busy for seconds to minutes, and every other user waited. The check now takes
milliseconds and accepts and refuses exactly the same values as before.
