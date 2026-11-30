---
title: A record move's "Moved from" stamp now works for URL and link references, and is never created for an empty move.
type: fixed
audience: admin
date: 2026-11-30
breaking: false
wc: WC-2026-11-30-move-identification-written
---
A `move_locator` definition that stamps the moved records with a reference held in a URL or a link field (the denomination move ships two) failed on every execute, and a re-run would have created a second reference. The reference is now written in the field's own shape and found again by its value. A move that moved no record creates no reference, and a reference whose text is in no installed language is refused instead of being created empty (a URL is stored language-neutral). See [Maintenance area](./core/areas/area_maintenance.md).
