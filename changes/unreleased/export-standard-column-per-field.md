---
title: The Standard export keeps every field you drill through the same relation.
type: fixed
audience: user
date: 2026-12-23
breaking: false
wc: WC-2026-12-23-export-value-column-per-field
---
Two fields of one related section, such as *Bibliography > Title* and *Bibliography >
Authors*, were exported as one column in the **Standard** format: it was headed with the
first field, held the values of the last one, and the other values were left out without a
notice. Each field now has its own column, as in the **Breakdown** format. Files exported
before with several fields of the same relation should be exported again. For API
consumers: the `key` of a `col` line now names the whole declared path when the path has
more than one step.
