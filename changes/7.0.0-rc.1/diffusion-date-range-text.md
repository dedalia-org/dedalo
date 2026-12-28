---
title: Dates can be published with only the parts they hold.
type: added
audience: admin
date: 2026-12-24
breaking: false
wc: WC-2026-12-24-diffusion-date-range-text
---
The new parser `parser_date::range_text` publishes `2012/05/16`, `2012/08` or `2012`, according to
what the date holds, and both ends of a range. Options: `separator` (default `/`) and
`range_separator` (default ` - `).
