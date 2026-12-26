---
title: A publication table with a repeated column name or an unreachable field says so.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
wc: WC-2026-12-23-diffusion-column-definitions
---
Two fields of one table with the same name stopped the whole publication element with a database error. The error now
names both fields, and a field of a table alias replaces the inherited one of the same name, as intended. A field whose
`ddo_map` never reaches the record is reported in every run instead of publishing an empty column in silence.

`field_point` columns are now created as text, because a point is published as text. If a table already has a `POINT`
column, drop the column and publish again. Tables with several hundred columns no longer fail on large batches.

An RDF property whose `ddo_map` never reaches the record is reported in the same way.
