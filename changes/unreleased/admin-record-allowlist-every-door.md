---
title: A record allow-list set on an administrator account now applies everywhere, not only in lists.
type: security
audience: admin
date: 2026-12-13
breaking: false
wc: WC-2026-08-12-filter-records-enforced
---
The user field that limits an account to chosen records of a section already narrowed an administrator's lists and searches. Opening a record directly, the related-records panels, the links shown inside other records, publication and the data-frame delete option did not apply it to administrators, so a record hidden from the list could still be opened. Every one of these now applies the same list. Administrator accounts without such a list are unaffected.
