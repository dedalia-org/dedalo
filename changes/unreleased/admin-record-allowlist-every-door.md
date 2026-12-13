---
title: A record allow-list set on an administrator account now applies everywhere, not only in lists.
type: security
audience: admin
date: 2026-12-13
breaking: false
wc: WC-2026-08-12-filter-records-enforced
---
The user field that limits an account to chosen records of a section already narrowed an administrator's lists and searches. Opening a record directly, the related-records panels, the links shown inside other records, publication, exports (the records chosen and the records reached through links), the AI search and the data-frame delete option did not apply it to administrators, so a record hidden from the list could still be opened or exported. A finished export also closes when the list changes afterwards, as it already did for other users. Every one of these now applies the same list. Administrator accounts without such a list are unaffected.
