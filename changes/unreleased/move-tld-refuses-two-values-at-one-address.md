---
title: The move_tld transform refuses a rename that would lose a value.
type: fixed
audience: admin
date: 2026-12-23
wc: WC-2026-12-23-address-moves-carry-everything
---
When two fields, or two sections, were renamed to the same identifier and a record used both, one value
silently replaced the other. Now nothing is written, in the dry run too, and the message names the records.
A record created in a section while it is being renamed is no longer left behind either.
