---
title: A published column over several linked records shows all of them, not only the last one.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
wc: WC-2026-12-23-diffusion-one-cell-several-values
---
When a publication field took its value from several linked records and its parsers left one value for each, only the
last record's value was published. All of them are now published: as a list in a JSON column, or joined with the
field's `records_separator` (` | ` when it has none) in a text column. A column that holds one number or one date still
shows the last value.

Publish the affected sections again to correct what is already public. A website that reads such a column as one single
value may now receive several. See [the parsers reference](./diffusion/parsers.md).
