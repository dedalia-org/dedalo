---
title: A column can group its values by an inner link of its path.
type: added
audience: admin
date: 2026-12-24
breaking: false
wc: WC-2026-12-24-diffusion-hop-levels
---
Values were always grouped by the first link of a column's path, so the terms of several scenes
were published as one list. In a `ddo_map` entry, the new key `level` moves that role to another
link: `"group"` publishes one group per linked record (`["12"] | ["15","16"]`), `"record"` makes
each linked record a separate record for `parser_helper::merge`. For text columns, the option
`groups_separator` of `parser_helper::merge` and `parser_locator::parents` sets the text between
groups.
