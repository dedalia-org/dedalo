---
title: Counting the records that point at a record reads the record id the same way as the related search.
type: fixed
audience: developer
date: 2026-12-13
breaking: false
wc: WC-2026-12-06-related-host-route-gate
---
A `count` or `read` request whose search object asks for related records (`mode: 'related'`) read each host id in `filter_by_locators` with its own rule. A blank id was judged as record 0 and refused. A non-numeric id, the form an external record uses, failed with an internal error. Both requests now read the id the way `related_search` does: an id that names no record of this installation is answered by the read grant on its section, so the two requests give the same answer for the same host list.
