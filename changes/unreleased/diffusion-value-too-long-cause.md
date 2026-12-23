---
title: "Diffusion: a published value too long for its declared column type now says so."
type: fixed
audience: admin
date: 2026-12-23
---
When a value was larger than a `field_text` column can hold (65,535 bytes), the error
said the live column was older than the ontology and advised altering it or dropping the
table. Dropping the table only created the same column again. The error now gives the
limit and the size of the value, and asks to widen the field to `field_mediumtext` in the
ontology first, then alter the live column or drop the table and re-publish. The same check now covers
`field_varchar`, measured in characters. A value refused for its type, range or charset
is reported as a mismatch, no longer as a column to widen.
