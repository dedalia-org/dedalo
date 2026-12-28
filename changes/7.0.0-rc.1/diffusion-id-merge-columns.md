---
title: Joining the values of one source no longer adds separators for the others.
type: fixed
audience: admin
date: 2026-12-25
breaking: false
wc: WC-2026-12-25-diffusion-id-merge-columns
---
In a column with several sources, a `parser_helper::merge` step with an `id` works on one of them, but
it also counted the fields of the others as empty: `Peter, Bagwell Purefoy, `. It now counts its own
fields only. Columns with such a step must be published again.
