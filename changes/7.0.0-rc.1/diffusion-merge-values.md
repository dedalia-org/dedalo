---
title: `parser_helper::merge` can treat the several values of one field apart from the records.
type: added
audience: admin
date: 2026-12-24
breaking: false
wc: WC-2026-12-24-diffusion-merge-values
---
`values_separator` sets the text between the values of one field, which until now was always the
one between records. `split_values` publishes each of those values as its own list element:
`["Arse","Saguntum"]` instead of `["Arse | Saguntum"]`. A list built with `merge` also keeps the
position declared with `empty_value`, which it dropped before.
