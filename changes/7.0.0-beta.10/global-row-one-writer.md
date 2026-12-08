---
title: Two publication elements can no longer silently overwrite each other's rows in a shared global table.
type: fixed
audience: admin
date: 2026-11-28
breaking: false
wc: WC-2026-11-28-global-row-one-writer
---
A global (aggregate) table holds one row per record and language. When two publication
elements whose databases have the same name published the same section through different
tables mapped into the same global table, both wrote that one row: whichever published last
won, and a column only one of the tables provides (for example the coin list an alias adds)
was emptied by the other. Nothing reported it.

Such an element is now refused when its publication is prepared: the validate report names
the global table, the database, the section and both tables. Give the elements different
databases, or keep the global map on only one of the tables. Two different tables count as two
writers even when they share a name. Elements in different databases,
or publishing different sections, are unaffected.
