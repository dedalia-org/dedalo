---
title: Reordering thesaurus terms now requires edit permission on the section the terms belong to.
type: security
audience: admin
date: 2026-11-28
breaking: false
wc: WC-2026-11-28-save-order-section-binding
---
Saving a new order of sibling terms in the thesaurus tree checked edit permission
only on the section named by the request. Thesauri that share one structure (all
the toponymy thesauri, for example) share one order field, so a user who could
edit one thesaurus and only read another could rewrite the order of the second,
and the change was recorded in its history under their name.

Now edit permission is required on every section the reordered terms belong to,
and every reordered term must be inside the user's projects; if one of them is
read-only or outside their projects, nothing is reordered and the request is
refused. Each term's order is also written on its own thesaurus's order field.
Users who already edit the thesauri they reorder see no change.
