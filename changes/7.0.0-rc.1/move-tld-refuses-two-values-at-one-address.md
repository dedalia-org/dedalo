---
title: The move_tld transform refuses a rename that would lose a value.
type: fixed
audience: admin
date: 2026-12-23
wc: WC-2026-12-23-address-moves-carry-everything
---
When two fields, or two sections, were renamed to the same identifier and a record used both, one value
silently replaced the other. Now nothing is written, in the dry run too, and the message names the records.
When both are fields of links and the new model makes them one, their entries can say so with `merge_links`:
the record then keeps both lists. The shipped `qdp_to_tch.json` says it for the conservation state and the
inspections of an object. An entry whose `perform` asks for something the transform does not do is refused too.
See [two link fields that become one](./core/areas/area_maintenance.md#two-link-fields-that-become-one).
A record created in a section while it is being renamed is no longer left behind either.
